import "@testing-library/dom";
import { StrictMode, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import type { IssueFilter, ModelInfo } from "@/lib/api";
import { issuePrompt, issueWorktreeName } from "@/lib/issueSession";
import type { IssuePipeline, IssuePipelineSettings } from "@/types/issuePipeline";
import type { Project } from "@/types/session";
import type { IssueDetails } from "@/lib/issueOps";
import { forgetIssueViewers } from "@/lib/issueViewer";
import { createIssueOpsMock, type IssueOpsMock } from "@/test/issueOpsMock";

const { invoke, openAutomation, catalog, sessionStore, pipelineStore, startPipeline, keepChoice } = vi.hoisted(() => ({
  keepChoice: vi.fn(async () => true),
  invoke: vi.fn(),
  openAutomation: vi.fn(),
  catalog: { models: [] as ModelInfo[] },
  pipelineStore: { pipelines: [] as IssuePipeline[] },
  startPipeline: vi.fn(),
  sessionStore: {
    projects: [{ path: "/repo", name: "Raccoon" }] as Project[],
    harnesses: [
      {
        id: "claude",
        name: "Claude Code",
        available: true,
        installHint: "",
        caps: {},
      },
      { id: "codex", name: "Codex", available: true, installHint: "", caps: {} },
    ],
    selectedProject: "/repo",
    sessions: [],
    newSessionPreset: null,
    workspaces: {},
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : () => null) }));
vi.mock("@/components/chat/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: ReactNode }) => children,
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
}));
vi.mock("@/components/chat/Dictation", () => ({
  NEW_SESSION_TARGET: "new",
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn() }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null }));
vi.mock("@/lib/dictation", () => ({ stopDictation: vi.fn() }));
vi.mock("@/lib/hotkeys", () => ({ hasEscapeOverlay: () => false, useHotkey: vi.fn(), useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  BYPASS_MODE: "bypassPermissions",
  DEFAULT_AUTOMATION_MODE: "bypassPermissions",
  PERMISSION_MODES: [
    { id: "manual", label: "Ask every time", hint: "" },
    { id: "auto", label: "Auto", hint: "" },
    { id: "bypassPermissions", label: "Full access", hint: "" },
  ],
  bypassEffect: () => ({ flag: "--dangerously-skip-permissions", effect: "Claude Code stops asking about anything." }),
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: (harness: string) => catalog.models.filter((m) => m.harness === harness),
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notePipelineState: vi.fn(), noteSessionStarted: vi.fn() }));
vi.mock("@/lib/pipelineLaunch", async (original) => ({ ...await original<typeof import("@/lib/pipelineLaunch")>(), keepChoice }));
vi.mock("@/lib/issuePipeline", async (original) => ({
  // What a pipeline means stays real; which ones exist, and starting one, are the test's.
  ...(await original<typeof import("@/lib/issuePipeline")>()),
  useIssuePipelines: () => pipelineStore.pipelines,
  startPipeline,
}));
vi.mock("@/lib/sessions", () => ({
  addProject: vi.fn(),
  clearNewSessionPreset: vi.fn(),
  openAutomation,
  selectProject: vi.fn(),
  selectSession: vi.fn(),
  upsertSession: vi.fn(),
  useSessionStore: () => sessionStore,
}));

const { NewSessionView } = await import("@/components/session/NewSessionView");
const { clearNewSessionPreset, selectSession, upsertSession } = await import("@/lib/sessions");
const { refreshModels } = await import("@/lib/models");
const { IssuesView } = await import("./IssuesView");
const { forgetAgentAccounts } = await import("@/lib/useSessionAgent");
/** The Mac's account index (#980) as `agent_accounts_list` answers it; undefined: no index, as before accounts. */
const accountIndex: { view: unknown } = { view: undefined };
const { noteSessionStarted } = await import("@/lib/notify");

const issues = [
  {
    provider: "github" as const,
    id: "11",
    identifier: "#11",
    number: 11,
    title: "Fix login timeout",
    url: "https://example.test/issues/11",
    state: "OPEN",
    stateType: "open" as const,
    labels: [{ name: "raccoon", color: "1D76DB" }],
    updatedAt: "2026-09-02T00:00:00Z",
    body: "First issue body.",
  },
  {
    provider: "github" as const,
    id: "12",
    identifier: "#12",
    number: 12,
    title: "Repair session target",
    url: "https://example.test/issues/12",
    state: "OPEN",
    stateType: "open" as const,
    labels: [],
    updatedAt: "2026-09-02T00:00:00Z",
    body: "Second issue body.",
  },
];

const linearIssues = issues.map((issue, index) => ({
  ...issue,
  provider: "linear" as const,
  id: `linear-${index + 1}`,
  identifier: `DEMO-${index + 1}`,
  number: index + 1,
  url: `https://example.test/linear/DEMO-${index + 1}`,
}));

const model = (id: string, label: string, harness: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id, label, harness, efforts: [], defaultEffort: null, acceptsImages: true,
  isDefault: false, upgrade: null, description: null, ...extra,
});
const models = [
  model("sonnet", "Sonnet", "claude", { alias: true }),
  model("opus", "Opus", "claude", { alias: true, resolved: "claude-opus-5-5", isDefault: true, efforts: ["low", "high", "max"], defaultEffort: "high" }),
  model("claude-opus-5", "Opus 5", "claude"),
  model("gpt-5.6-sol", "GPT-5.6 Sol", "codex", { efforts: ["medium", "high"], defaultEffort: "high" }),
  model("gpt-6-astra", "GPT-6 Astra", "codex", { isDefault: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" }),
  model("fixed-model", "Fixed effort model", "codex"),
];

function mockBackend() {
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (command === "linear_status") return { connected: true };
    if (command === "linear_teams") return [];
    if (command === "gh_available") return true;
    if (command === "github_repo") return "terminalx-ai/raccoon";
    if (command === "work_status") {
      return { isRepo: true, dirty: false, branch: "main", upstream: "origin/main", ahead: 0, behind: 0, defaultBranch: "main", aheadOfBase: 0, head: "abc" };
    }
    if (command === "preview_workspace_name") {
      const requested = String(args?.requested ?? "").trim();
      return requested ? requested.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "quiet-amber-fox";
    }
    if (command === "issues_list") return args?.provider === "linear" ? linearIssues : issues;
    if (command === "automation_issue_preview") return issues;
    if (command === "automation_create") {
      return {
        id: "automation-99",
        ...((args as { input: Record<string, unknown> }).input),
        nextRunAt: "2026-09-07T09:00:00Z",
        lastRunAt: null,
        lastOutcome: null,
        created: "2026-09-04T00:00:00Z",
        modified: "2026-09-04T00:00:00Z",
      };
    }
    if (command === "issue_details") return [...issues, ...linearIssues].find((issue) => issue.id === args?.id);
    if (command === "issue_pipeline_set_resolve_conflicts") return pipelineOf(issues[0], { resolveConflicts: args?.value as boolean });
    if (command === "create_session") {
      const req = (args as { req: Record<string, unknown> }).req;
      return {
        id: "session-1",
        projectPath: "/repo",
        cwd: "/repo/.raccoon/worktrees/12-repair-session-target",
        worktreeName: req.worktreeName,
        branch: "raccoon/12-repair-session-target",
        worktreeRemoved: false,
        title: req.title,
        created: "2026-09-02T00:00:00Z",
        modified: "2026-09-02T00:00:00Z",
        archived: false,
        pinned: false,
        issue: req.issue,
        tabs: [{ id: "tab-1", ...(req.tab as object) }],
      };
    }
    if (command === "agent_accounts_list") return accountIndex.view;
    return undefined;
  });
}

/** The one Filter button, on one of its lines ("State", "Working on it"). */
async function openFilter(line: string) {
  if (!screen.queryByRole("dialog", { name: "Filter issues" })) fireEvent.click(await screen.findByRole("button", { name: /^Filter/ }));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${line}: `) }));
}
async function closeFilter() {
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}
/** Narrows the list to `choice` in the Assignee filter: "Anyone", "Me", "Nobody" or a person. */
async function chooseAssignee(choice: string) {
  await openFilter("Assignee");
  const menu = await screen.findByRole("dialog", { name: "Filter by assignee" });
  fireEvent.click(await within(menu).findByRole(["Anyone", "Me", "Nobody"].includes(choice) ? "button" : "option", { name: choice }));
  await screen.findByRole("dialog", { name: "Filter issues" });
  await closeFilter();
}

/** The start's less-used choices are folded under its own name. */
function openOptions() {
  const button = screen.getByRole("button", { name: /^Session options/ });
  if (button.getAttribute("aria-expanded") === "false") fireEvent.click(button);
}
function issueSwitch() {
  openOptions();
  return screen.getByRole("switch", { name: "Start issue in a new worktree" });
}

const MERGE_SWITCH = "Merge when green";
const BRIEF = "End every reply with a status block.";

function pipelineOf(issue: Pick<(typeof issues)[number], "provider" | "id" | "identifier" | "title" | "url">, patch: Partial<IssuePipeline> = {}): IssuePipeline {
  return {
    id: "pipeline-1", projectPath: "/repo",
    issue: { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url },
    branch: "raccoon/11-fix-login-timeout",
    author: { sessionId: "session-1", tabId: "tab-1" }, reviewer: null,
    autoMerge: false, stopped: false, stage: "work", state: "working", reason: null, note: "The author session is working on the issue.",
    pr: null, round: 0, maxRounds: 3, reviewCommit: null, verdict: null, securityAreas: [], merged: null, events: [],
    created: "2026-09-02T00:00:00.000Z", modified: "2026-09-02T00:00:00.000Z",
    ...patch,
  };
}

const nativeSetTimeout = window.setTimeout;
let timerSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  timerSpy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) =>
    nativeSetTimeout(fn, delay === 250 ? 0 : delay, ...args)) as typeof window.setTimeout);
  invoke.mockReset();
  openAutomation.mockReset();
  pipelineStore.pipelines = [];
  sessionStore.projects = [{ path: "/repo", name: "Raccoon" }];
  startPipeline.mockReset();
  startPipeline.mockImplementation(async (_sessionId: string, _tabId: string, autoMerge: boolean | null) => ({ pipeline: pipelineOf(issues[0], { autoMerge: !!autoMerge }), authorBrief: BRIEF }));
  vi.mocked(upsertSession).mockClear();
  vi.mocked(selectSession).mockClear();
  vi.mocked(noteSessionStarted).mockClear();
  vi.mocked(refreshModels).mockReset();
  catalog.models = models;
  mockBackend();
  setPrefs({
    issueFilters: {},
    lastProject: "/repo",
    lastAgent: "claude",
    lastModel: {},
    lastEffort: {},
    lastMode: "auto",
    issueProvider: "github",
    useWorktree: true,
    // A favourite starred in one test would otherwise become what the next test's new chats start with.
    favourites: [],
    favouriteSlots: [],
  });
});

afterEach(() => {
  timerSpy?.mockRestore();
  timerSpy = null;
  cleanup();
});

describe("issue session targets", () => {
  it("does not clear the workspace destination during Strict Mode effect replay", async () => {
    vi.mocked(clearNewSessionPreset).mockClear();
    render(<StrictMode><NewSessionView /></StrictMode>);
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "preview_workspace_name")).toBe(true));
    expect(clearNewSessionPreset).not.toHaveBeenCalled();
  });

  it("names a new session's worktree after what it is asked to do", async () => {
    render(<NewSessionView />);
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "preview_workspace_name")).toBe(true));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Build the checkout feature" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
    const [, args] = invoke.mock.calls.find(([command]) => command === "create_session") as [string, { req: Record<string, unknown> }];
    expect(args.req).toMatchObject({ useWorktree: true, worktreeName: "build-checkout-feature" });
    await waitFor(() => expect(selectSession).toHaveBeenCalledWith("session-1"));
    expect(noteSessionStarted).not.toHaveBeenCalled();
  });

  it("resets an issue's one-off worktree choice for the next issue", async () => {
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    expect(issueSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("11-fix-login-timeout")).toBeTruthy();
    expect(screen.getByText("main", { selector: "span.font-mono" })).toBeTruthy();

    fireEvent.click(issueSwitch());
    expect(issueSwitch().getAttribute("aria-checked")).toBe("false");
    expect(getPrefs().useWorktree).toBe(true);

    fireEvent.click(screen.getByText("Repair session target"));
    await screen.findByText("Second issue body.");
    expect(issueSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("12-repair-session-target")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
    const [, args] = invoke.mock.calls.find(([command]) => command === "create_session") as [string, { req: Record<string, unknown> }];
    expect(args.req).toMatchObject({ title: "#12 Repair session target", useWorktree: true, onMain: false, worktreeName: "12-repair-session-target" });
  });

  it("uses the Settings default when the issue start surface opens", async () => {
    setPrefs({ useWorktree: false });
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");

    expect(issueSwitch().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
    const [, args] = invoke.mock.calls.find(([command]) => command === "create_session") as [string, { req: Record<string, unknown> }];
    expect(args.req).toMatchObject({ title: "#11 Fix login timeout", useWorktree: false, onMain: true, worktreeName: "11-fix-login-timeout" });
  });

  it("opens the shared automation editor from an issue label", async () => {
    render(<IssuesView />);
    const row = (await screen.findByText("Fix login timeout")).closest("button")!;
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByText("Automate this label: raccoon…"));

    expect(await screen.findByRole("heading", { name: "New automation" })).toBeTruthy();
    expect(screen.getByDisplayValue("terminalx-ai/raccoon")).toBeTruthy();
    expect(screen.getByDisplayValue("label:raccoon")).toBeTruthy();
    expect(await screen.findByText("2 matching issues")).toBeTruthy();
    const modal = screen.getByTestId("automation-editor-modal");
    expect(modal.getAttribute("role")).toBe("dialog");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to issues" }));
    expect(await screen.findByRole("button", { name: /#11Fix login timeout/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "New automation" })).toBeNull();
    expect(screen.queryByTestId("automation-editor-modal")).toBeNull();
  });

  it("opens the saved automation detail after creating from an issue", async () => {
    render(<IssuesView />);
    const row = (await screen.findByText("Fix login timeout")).closest("button")!;
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByText("Automate this label: raccoon…"));

    await screen.findByText("2 matching issues");
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));

    await waitFor(() => expect(openAutomation).toHaveBeenCalledWith("automation-99"));
  });

  it("defaults an issue automation to Full access, not the interactive-session mode, and says so", async () => {
    // The interactive preference is "auto" (see beforeEach); it must not leak in.
    render(<IssuesView />);
    const row = (await screen.findByText("Fix login timeout")).closest("button")!;
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByText("Automate this label: raccoon…"));
    await screen.findByRole("heading", { name: "New automation" });

    const permissions = screen.getByTitle("Permissions");
    expect(permissions.textContent).toBe("Full access");
    const warning = screen.getByRole("note", { name: "Full access warning" });
    expect(warning.textContent).toContain("Claude Code stops asking about anything.");
    expect(screen.getByText(/Issue titles and descriptions can be untrusted/).textContent).toContain("quoted as context");
    expect(screen.queryByText(/start in Auto permissions/)).toBeNull();

    await screen.findByText("2 matching issues");
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await waitFor(() => expect(openAutomation).toHaveBeenCalledWith("automation-99"));
    const [, args] = invoke.mock.calls.find(([command]) => command === "automation_create") as [string, { input: Record<string, unknown> }];
    expect(args.input).toMatchObject({ mode: "bypassPermissions", issueTrigger: expect.objectContaining({ repo: "terminalx-ai/raccoon", query: "label:raccoon" }) });
  });

  it("saves a different mode chosen for an issue automation", async () => {
    render(<IssuesView />);
    const row = (await screen.findByText("Fix login timeout")).closest("button")!;
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByText("Automate this label: raccoon…"));
    await screen.findByRole("heading", { name: "New automation" });

    fireEvent.click(screen.getByTitle("Permissions"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Ask every time" }));
    expect(screen.queryByRole("note", { name: "Full access warning" })).toBeNull();
    await screen.findByText("2 matching issues");
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await waitFor(() => expect(openAutomation).toHaveBeenCalledWith("automation-99"));
    const [, args] = invoke.mock.calls.find(([command]) => command === "automation_create") as [string, { input: Record<string, unknown> }];
    expect(args.input).toMatchObject({ mode: "manual" });
  });
});

function launchRequest() {
  const call = invoke.mock.calls.find(([command]) => command === "create_session");
  expect(call).toBeDefined();
  return call![1].req;
}

// Agent, model, effort and permissions are one menu: the efforts in it, the models one level in.
const shownModel = () => screen.getByTestId("agent-model").textContent;
const shownEffort = () => screen.queryByTestId("agent-effort")?.textContent ?? null;

async function openAgentMenu() {
  fireEvent.click(screen.getByTestId("agent-menu"));
  return screen.findByRole("menu");
}

async function modelMenu() {
  const top = await openAgentMenu();
  return within(top).getByTestId("model-picker-model");
}

async function closeMenus() {
  for (const menu of screen.queryAllByRole("menu", { hidden: true }).reverse()) fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
}

async function pickModel(name: string) {
  fireEvent.click(within(await modelMenu()).getByRole("menuitemradio", { name, hidden: true }));
  await closeMenus();
}

/** Opens the picker and returns the Agent, Model, or Effort pane (or opens a submenu for other rows). */
async function rowMenu(row: RegExp) {
  const top = await openAgentMenu();
  const section = row.test("Agent") ? "agent" : row.test("Model") ? "model" : row.test("Effort") ? "effort" : null;
  if (section) return within(top).getByTestId(`model-picker-${section}`);
  fireEvent.keyDown(within(top).getByRole("menuitem", { name: row }), { key: "ArrowRight" });
  await waitFor(() => expect(screen.getAllByRole("menu", { hidden: true }).length).toBe(2));
  return screen.getAllByRole("menu", { hidden: true }).at(-1)!;
}

async function pickEffort(name: string) {
  fireEvent.click(within(await rowMenu(/^Effort/)).getByRole("menuitemradio", { name, hidden: true }));
  await closeMenus();
}

async function pickAgent(name: string) {
  fireEvent.click(within(await rowMenu(/^Agent/)).getByRole("menuitem", { name: new RegExp(`^${name}`), hidden: true }));
  await closeMenus();
}

async function openIssue(provider: "github" | "linear", onCreated = vi.fn()) {
  setPrefs({ issueProvider: provider });
  const view = render(<IssuesView onCreated={onCreated} />);
  fireEvent.click(await screen.findByText("Fix login timeout"));
  await screen.findByText("First issue body.");
  return view;
}

async function startIssue() {
  fireEvent.click(screen.getByRole("button", { name: "Start session" }));
  await waitFor(() => expect(upsertSession).toHaveBeenCalled());
  return launchRequest();
}

describe("starting work without leaving Issues", () => {
  it.each(["github", "linear"] as const)("keeps the selected %s issue, list, search, filters and scroll while delivering its prompt", async (provider) => {
    const onCreated = vi.fn();
    await openIssue(provider, onCreated);
    const root = screen.getByTestId("issues-view");
    const detail = screen.getByTestId("issue-detail");
    const list = root.querySelector<HTMLElement>(".overflow-y-scroll")!;
    fireEvent.change(screen.getByRole("searchbox", { name: "Search issues" }), { target: { value: "login" } });
    await waitFor(() => expect(invoke.mock.calls.filter(([cmd]) => cmd === "issues_list").at(-1)?.[1]).toMatchObject({ filter: expect.objectContaining({ search: "login" }) }));
    list.scrollTop = 160;
    const filters = getPrefs().issueFilters;
    const rows = list.textContent;

    await startIssue();
    await waitFor(() => expect(noteSessionStarted).toHaveBeenCalled());
    expect(selectSession).not.toHaveBeenCalled();
    expect(screen.getByTestId("issues-view")).toBe(root);
    expect(screen.getByTestId("issue-detail")).toBe(detail);
    expect(detail.textContent).toContain("First issue body.");
    expect((screen.getByRole("searchbox", { name: "Search issues" }) as HTMLInputElement).value).toBe("login");
    expect(getPrefs().issueFilters).toEqual(filters);
    expect(list.textContent).toBe(rows);
    expect(list.scrollTop).toBe(160);
    const issue = provider === "github" ? issues[0] : linearIssues[0];
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", `${issuePrompt(issue)}\n\n${BRIEF}`);
  });

  it("shows a failed start on the panel without a notice or navigation", async () => {
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "create_session") throw new Error("Worktree creation failed");
      return base(command, args);
    });
    const onCreated = vi.fn();
    await openIssue("github", onCreated);
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(await screen.findByText("Worktree creation failed")).toBeTruthy();
    expect(screen.getByTestId("issue-detail").textContent).toContain("First issue body.");
    expect(selectSession).not.toHaveBeenCalled();
    expect(noteSessionStarted).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe("the pipeline an issue session starts", () => {
  // A project that chose nothing for the launch switches.
  const settings = (patch: Partial<IssuePipelineSettings>): IssuePipelineSettings => ({
    enabled: true, requirePerson: false, maxRounds: 3, mergeMethod: "merge",
    protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [],
    ...patch,
  });
  // A pipeline's own switch is on its panel; the one for a start is behind the start row's options.
  const mergeSwitch = () => {
    if (!screen.queryByRole("switch", { name: MERGE_SWITCH })) openOptions();
    return screen.getByRole("switch", { name: MERGE_SWITCH });
  };
  /** The start's two switches, conflicts first, as their row shows them. */
  const launchSwitches = () => {
    mergeSwitch();
    return [screen.getByRole("switch", { name: "Resolve conflicts automatically" }), mergeSwitch()].map((toggle) => toggle.getAttribute("aria-checked"));
  };
  const resolveChoices = () => invoke.mock.calls.filter(([command]) => command === "issue_pipeline_set_resolve_conflicts").map(([, args]) => args);
  async function open(title = "Fix login timeout", onCreated = vi.fn()) {
    render(<IssuesView onCreated={onCreated} />);
    fireEvent.click(await screen.findByText(title));
    await screen.findByText(title === "Fix login timeout" ? "First issue body." : "Second issue body.");
    return onCreated;
  }
  async function start() {
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(noteSessionStarted).toHaveBeenCalled());
  }

  // #700: nobody has to remember to turn them on for each issue.
  it.each(["github", "linear"] as const)("starts a %s issue set to resolve conflicts and merge when green", async (provider) => {
    setPrefs({ issueProvider: provider });
    const onCreated = await open();
    expect(launchSwitches()).toEqual(["true", "true"]);
    expect(screen.getByText("Opens a pull request and reviews it. Without merge, it stops at Ready to merge.")).toBeTruthy();
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", true, {});
    expect(resolveChoices()).toEqual([{ id: "pipeline-1", value: true }]);
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", `${issuePrompt(provider === "github" ? issues[0] : linearIssues[0])}\n\n${BRIEF}`);
    expect(selectSession).not.toHaveBeenCalled();
    expect(noteSessionStarted).toHaveBeenCalledWith("session-1", "tab-1", "claude", `${provider === "github" ? "#11" : "DEMO-1"} Fix login timeout`);
    // The pipeline is started for the session that exists, before its first prompt is sent.
    expect(vi.mocked(upsertSession).mock.invocationCallOrder[0]).toBeLessThan(startPipeline.mock.invocationCallOrder[0]);
    expect(startPipeline.mock.invocationCallOrder[0]).toBeLessThan(onCreated.mock.invocationCallOrder[0]);
  });

  it.each(["github", "linear"] as const)("starts a %s issue with a switch turned off for that launch only", async (provider) => {
    setPrefs({ issueProvider: provider });
    await open();
    fireEvent.click(mergeSwitch());
    expect(launchSwitches()).toEqual(["true", "false"]);
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", false, {});
    expect(resolveChoices()).toEqual([{ id: "pipeline-1", value: true }]);
    // Kept with the session, which a later message or a copy of it follows.
    expect(keepChoice).toHaveBeenCalledWith("session-1", expect.objectContaining({ kept: { autoMerge: false, on: true } }));
    // The next issue starts with both on again, and so does this one if opened again.
    fireEvent.click(screen.getByText("Repair session target"));
    await screen.findByText("Second issue body.");
    expect(launchSwitches()).toEqual(["true", "true"]);
    fireEvent.click(screen.getByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    expect(launchSwitches()).toEqual(["true", "true"]);
  });

  it("keeps both off in a project that turned them off", async () => {
    sessionStore.projects = [{ path: "/repo", name: "Raccoon", issuePipeline: settings({ autoMerge: false, resolveConflicts: false }) }];
    await open();
    expect(launchSwitches()).toEqual(["false", "false"]);
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", false, {});
    // The started pipeline already holds the project's off: nothing to change.
    expect(resolveChoices()).toEqual([]);
  });

  it("starts each issue at the project's default, and does not carry one issue's choice to the next", async () => {
    sessionStore.projects = [{ path: "/repo", name: "Raccoon", issuePipeline: settings({ autoMerge: true }) }];
    await open();
    expect(mergeSwitch().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(mergeSwitch());
    expect(mergeSwitch().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByText("Repair session target"));
    await screen.findByText("Second issue body.");
    expect(mergeSwitch().getAttribute("aria-checked")).toBe("true");
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", true, {});
  });

  it.each([
    ["left to its default", settings({ requirePerson: true })],
    ["turned on", settings({ autoMerge: true, requirePerson: true })],
  ])("cannot be set to merge in a project that has a person do the merge, with the switch %s", async (_, chosen) => {
    sessionStore.projects = [{ path: "/repo", name: "Raccoon", issuePipeline: chosen }];
    await open();
    expect(launchSwitches()).toEqual(["true", "false"]);
    expect(mergeSwitch().hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("This project requires a person to merge.")).toBeTruthy();
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", false, {});
  });

  it("is not started for a session on the project's own checkout, which has no branch to open a pull request from", async () => {
    const onCreated = await open();
    fireEvent.click(issueSwitch());
    expect(screen.queryByRole("switch", { name: MERGE_SWITCH })).toBeNull();
    expect(screen.getByText("No pull request is opened for a session on the project’s own checkout.")).toBeTruthy();
    await start();
    expect(startPipeline).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", issuePrompt(issues[0]));
  });

  it("is not started in a project that turned it off", async () => {
    sessionStore.projects = [{ path: "/repo", name: "Raccoon", issuePipeline: settings({ enabled: false }) }];
    const onCreated = await open();
    expect(screen.queryByRole("switch", { name: MERGE_SWITCH })).toBeNull();
    expect(screen.queryByText(/No pull request is opened/)).toBeNull();
    await start();
    expect(startPipeline).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", issuePrompt(issues[0]));
  });

  it("still starts the session when the pipeline cannot start, and says it did not", async () => {
    startPipeline.mockRejectedValue("The issue pipeline needs a Git project.");
    const onCreated = await open();
    await start();
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", issuePrompt(issues[0]));
    const { getErrorToasts, dismissErrorKey } = await import("@/lib/errorToasts");
    expect(getErrorToasts().some((toast) => toast.key === "issue-pipeline" && String(toast.cause).includes("needs a Git project"))).toBe(true);
    dismissErrorKey("issue-pipeline");
  });

  it("shows an issue's pipeline on its page and in the list, with the switch where the pipeline is", async () => {
    pipelineStore.pipelines = [
      pipelineOf(issues[0], {
        stage: "merge", state: "readyToMerge", autoMerge: false, round: 1,
        reason: { kind: "autoMergeOff" }, note: "Reviewed, checks passed. Automatic merge is off for this issue.",
        pr: { number: 7, url: "https://example.test/pull/7", base: "main" },
      }),
    ];
    await open();
    // In the list row and at the head of the panel.
    expect(screen.getAllByText("Ready to merge")).toHaveLength(2);
    expect(screen.getByText("Reviewed, checks passed. Automatic merge is off for this issue.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Pull request #7/ })).toBeTruthy();
    // One switch for the issue: the pipeline's own.
    expect(screen.getAllByRole("switch", { name: MERGE_SWITCH })).toHaveLength(1);
    expect(screen.getByTestId("issue-pipeline").contains(mergeSwitch())).toBe(true);
    // The other issue has none, and offers the switch for its start: on, whatever the first one's pipeline holds.
    fireEvent.click(screen.getByText("Repair session target"));
    await screen.findByText("Second issue body.");
    expect(screen.queryByTestId("issue-pipeline")).toBeNull();
    expect(mergeSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("starts an issue again with the choice its pipeline already holds", async () => {
    pipelineStore.pipelines = [pipelineOf(issues[0], { autoMerge: true, state: "needsYou", note: "The author session stopped before it finished." })];
    await open();
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", true, {});
  });

  // Its launch switches are hidden behind its pipeline's: what they default to must not come back unseen.
  it("starts an issue again with conflict resolution as its pipeline has it, not as an issue's start defaults it", async () => {
    pipelineStore.pipelines = [pipelineOf(issues[0], { autoMerge: false, resolveConflicts: false, state: "needsYou", note: "The author session stopped before it finished." })];
    // As the app answers for an issue in a project that chose nothing: both on.
    startPipeline.mockImplementation(async (_sessionId: string, _tabId: string, autoMerge: boolean | null) => ({ pipeline: pipelineOf(issues[0], { autoMerge: !!autoMerge, resolveConflicts: true }), authorBrief: BRIEF }));
    await open();
    // The one switch shown is the pipeline's own, on its panel.
    const shown = screen.getByRole("switch", { name: "Resolve conflicts automatically" });
    expect(screen.getByTestId("issue-pipeline").contains(shown)).toBe(true);
    expect(shown.getAttribute("aria-checked")).toBe("false");
    await start();
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", false, {});
    expect(resolveChoices()).toEqual([{ id: "pipeline-1", value: false }]);
  });
});

describe("an issue its merge closed", () => {
  // The tracker lists open issues, so this one is no longer among them.
  const closed = { ...issues[0], id: "9", identifier: "#9", number: 9, title: "Ship the exporter", url: "https://example.test/issues/9", state: "CLOSED", stateType: "completed" as const, body: "Closed issue body." };
  const merged = (issue: Parameters<typeof pipelineOf>[0], patch: Partial<IssuePipeline> = {}) =>
    pipelineOf(issue, {
      id: `pipeline-${issue.id}`, stage: "merge", state: "merged", round: 1, note: "TerminalX merged pull request #7 at abc1234 into main.",
      pr: { number: 7, url: "https://example.test/pull/7", base: "main" },
      ...patch,
    });
  /** The tracker as it answers once `gone` are closed. */
  type Row = { id: string } & Record<string, unknown>;
  function tracker(gone: Row[], open: Row[] = issues) {
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "issues_list") return open;
      if (command === "issue_details") return [...gone, ...open].find((issue) => issue.id === args?.id);
      return backend(command, args);
    });
  }
  const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).length;
  const unlisted = () => screen.getByTestId("issues-unlisted");

  it("stays reachable below the list, with its record and what the tracker says of it now", async () => {
    tracker([closed]);
    pipelineStore.pipelines = [merged(closed)];
    render(<IssuesView />);
    await screen.findByText("Fix login timeout");
    const row = within(unlisted()).getByRole("button", { name: /Ship the exporter/ });
    // The row says where the pipeline stands and claims nothing of the issue's own state.
    expect(row.textContent).toContain("Merged");
    expect(row.textContent).not.toMatch(/OPEN|CLOSED|·/);
    // An issue the tracker still lists is not repeated there.
    expect(within(unlisted()).queryByText("Fix login timeout")).toBeNull();

    fireEvent.click(row);
    await screen.findByText("Closed issue body.");
    expect(invoke).toHaveBeenCalledWith("issue_details", { projectPath: "/repo", provider: "github", id: "9" });
    expect(screen.getByText("CLOSED")).toBeTruthy();
    expect(within(screen.getByTestId("issue-pipeline")).getByText("TerminalX merged pull request #7 at abc1234 into main.")).toBeTruthy();
  });

  it("is listed once, by its newest pipeline, and only for the tracker and project in view", async () => {
    tracker([closed]);
    pipelineStore.pipelines = [
      merged(closed, { id: "older", state: "needsYou", note: "The review limit was reached.", created: "2026-09-01T00:00:00.000Z" }),
      merged(closed, { id: "newer", created: "2026-09-03T00:00:00.000Z" }),
      merged({ ...closed, id: "8", identifier: "#8", title: "Another project's issue", url: "https://example.test/issues/8" }, { projectPath: "/elsewhere" }),
      merged({ ...linearIssues[0], id: "lin-7", identifier: "DEMO-7", title: "A Linear issue", url: "https://example.test/linear/DEMO-7" } as never),
    ];
    render(<IssuesView />);
    await screen.findByText("Fix login timeout");
    const rows = within(unlisted()).getAllByRole("button");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("Ship the exporter");
    expect(rows[0].textContent).toContain("Merged");
  });

  it("follows the search like the list above it, and shows when no open issue matches", async () => {
    tracker([closed], []);
    pipelineStore.pipelines = [merged(closed)];
    render(<IssuesView />);
    expect(within(await screen.findByTestId("issues-unlisted")).getByText("Ship the exporter")).toBeTruthy();
    expect(screen.getByText("No open issues match.")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Search"), { target: { value: "exporter" } });
    expect(within(unlisted()).getByText("Ship the exporter")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Search"), { target: { value: "timeout" } });
    expect(screen.queryByTestId("issues-unlisted")).toBeNull();
  });

  it("is read again, with the list, a moment after its pipeline merges", async () => {
    timerSpy?.mockRestore();
    timerSpy = null;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      pipelineStore.pipelines = [pipelineOf(issues[0], { stage: "merge", state: "readyToMerge", round: 1 })];
      const view = render(<IssuesView />);
      fireEvent.click(await screen.findByText("Fix login timeout"));
      await screen.findByText("First issue body.");
      expect([calls("issues_list"), calls("issue_details")]).toEqual([1, 1]);

      // The merge closes the issue on the tracker.
      tracker([{ ...issues[0], state: "CLOSED", stateType: "completed" as const }], [issues[1]]);
      pipelineStore.pipelines = [merged(issues[0], { id: "pipeline-1" })];
      view.rerender(<IssuesView />);
      await act(async () => void (await vi.advanceTimersByTimeAsync(2900)));
      expect(calls("issues_list")).toBe(1);
      await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
      await waitFor(() => expect([calls("issues_list"), calls("issue_details")]).toEqual([2, 2]));

      // Its page stays open and now says what the tracker says; its row has moved below the list.
      await screen.findByText("CLOSED");
      expect(screen.getByText("First issue body.")).toBeTruthy();
      expect(within(unlisted()).getByText("Fix login timeout")).toBeTruthy();
      expect(screen.getByTestId("issue-pipeline")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the page as it is while a refresh reads the issue again", async () => {
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    // No blank page and no "Loading…" between the two answers.
    expect(screen.getByText("First issue body.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    await waitFor(() => expect(calls("issue_details")).toBe(2));
    expect(screen.getByText("First issue body.")).toBeTruthy();
  });
});

describe.each(["github", "linear"] as const)("%s issue agent choices", (provider) => {
  it.each(["claude", "codex"])("matches New Session defaults and launch choices for %s", async (agent) => {
    setPrefs({ lastAgent: agent });
    const composer = render(<NewSessionView useWorktree={false} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Synthetic task" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(upsertSession).toHaveBeenCalled());
    const tab = launchRequest().tab;
    expect(tab).toEqual(agent === "codex"
      ? { harness: "codex", model: "gpt-6-astra", effort: "medium", permissionMode: "auto" }
      : { harness: "claude", model: "opus", effort: "high", permissionMode: "auto" });
    composer.unmount();
    invoke.mockClear();
    vi.mocked(upsertSession).mockClear();

    await openIssue(provider);
    expect((await startIssue()).tab).toEqual(tab);
    // Merely showing defaults does not overwrite saved preferences.
    expect(getPrefs().lastModel).toEqual({});
    expect(getPrefs().lastEffort).toEqual({});
  });

  it("persists explicit choices and sends them with the issue context and target", async () => {
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol", claude: "sonnet" }, lastEffort: { codex: "high", claude: "max" }, lastMode: "manual" });
    const onCreated = vi.fn();
    const view = await openIssue(provider, onCreated);
    expect(shownModel()).toBe("GPT-5.6 Sol");
    expect(shownEffort()).toBe("High");
    await pickModel("GPT-6 Astra");
    await pickEffort("Medium");
    expect(getPrefs().lastModel).toEqual({ codex: "gpt-6-astra", claude: "sonnet" });
    expect(getPrefs().lastEffort).toEqual({ codex: "medium", claude: "max" });
    const issue = provider === "github" ? issues[0] : linearIssues[0];
    const tab = { harness: "codex", model: "gpt-6-astra", effort: "medium", permissionMode: "manual" };
    expect(await startIssue()).toMatchObject({
      projectPath: "/repo", title: `${issue.identifier} ${issue.title}`,
      useWorktree: true, onMain: false, worktreeName: issueWorktreeName(issue.identifier, issue.title),
      issue: { provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url }, tab,
    });
    expect(upsertSession).toHaveBeenCalledWith(expect.objectContaining({ tabs: [{ id: "tab-1", ...tab }] }));
    expect(selectSession).not.toHaveBeenCalled();
    expect(noteSessionStarted).toHaveBeenCalledWith("session-1", "tab-1", "codex", `${issue.identifier} ${issue.title}`);
    // The issue itself, then how the pipeline wants the work handed over.
    expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", `${issuePrompt(issue)}\n\n${BRIEF}`);
    // Set to merge when green, as every issue starts unless its project says otherwise.
    expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", true, {});
    view.unmount();
    render(<NewSessionView />);
    const agent = screen.getByTestId("agent-menu");
    // The new-session box says the model on its chip and permissions on their own button.
    await waitFor(() => expect(agent.getAttribute("aria-label")).toBe("GPT-6 Astra Medium"));
    expect(agent.getAttribute("title")).toMatch(/^Codex · /);
    expect(screen.getByTestId("new-session-permission-mode").textContent).toContain("Ask every time");
  });

  it("switches agents using each provider's saved model and supported efforts", async () => {
    setPrefs({ lastModel: { claude: "opus", codex: "gpt-5.6-sol" }, lastEffort: { claude: "max", codex: "medium" } });
    await openIssue(provider);
    await pickAgent("Codex");
    expect(shownModel()).toBe("GPT-5.6 Sol");
    expect(shownEffort()).toBe("Medium");
    expect(within(await modelMenu()).getAllByRole("menuitemradio", { hidden: true }).map((item) => item.textContent)).toEqual(["GPT-5.6 Sol", "GPT-6 Astra", "Fixed effort model"]);
    await closeMenus();
    await pickAgent("Claude Code");
    expect(shownModel()).toMatch(/^Opus/);
    expect(shownEffort()).toBe("Max");
    expect(getPrefs().lastAgent).toBe("claude");
    expect((await startIssue()).tab).toMatchObject({ harness: "claude", model: "opus", effort: "max" });
  });

  it("retains compatible effort and replaces unsupported effort when models change", async () => {
    setPrefs({ lastAgent: "codex", lastEffort: { codex: "high" } });
    await openIssue(provider);
    await pickModel("GPT-5.6 Sol");
    expect(shownEffort()).toBe("High");
    await pickModel("GPT-6 Astra");
    await pickEffort("Extra high");
    await pickModel("GPT-5.6 Sol");
    expect(shownEffort()).toBe("High");
    expect(within(await rowMenu(/^Effort/)).getAllByRole("menuitemradio", { hidden: true }).map((item) => item.textContent)).toEqual(["Medium", "High"]);
    await closeMenus();
    expect((await startIssue()).tab).toMatchObject({ model: "gpt-5.6-sol", effort: "high" });
  });

  it("hides effort and sends null for a model without configurable effort", async () => {
    setPrefs({ lastAgent: "codex", lastEffort: { codex: "xhigh" } });
    await openIssue(provider);
    await pickModel("Fixed effort model");
    expect(shownEffort()).toBeNull();
    expect((await startIssue()).tab).toMatchObject({ model: "fixed-model", effort: null });
  });

  it.each(["retired-model", "opus"])("replaces stale model %s and unsupported saved effort with valid defaults", async (saved) => {
    setPrefs({ lastAgent: "codex", lastModel: { codex: saved }, lastEffort: { codex: "max" } });
    await openIssue(provider);
    expect(shownModel()).toBe("GPT-6 Astra");
    expect(shownEffort()).toBe("Medium");
    expect((await startIssue()).tab).toMatchObject({ harness: "codex", model: "gpt-6-astra", effort: "medium" });
  });

  it("opens, navigates, and selects model and effort with the keyboard", async () => {
    // A first favourite already pinned (on the agent this form starts on, as the first favourite leads new chats),
    // so starring one here does not also make it what new chats start with.
    setPrefs({ lastAgent: "codex", favourites: [{ provider: "codex", model: "gpt-6-astra", effort: null, fast: false }] });
    await openIssue(provider);
    const button = screen.getByTestId("agent-menu");
    button.focus();
    fireEvent.keyDown(button, { key: "ArrowDown" });
    const top = await screen.findByRole("menu");
    const sol = await within(within(top).getByTestId("model-picker-model")).findByRole("menuitemradio", { name: "GPT-5.6 Sol", hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(sol));
    // The arrow keys move model to model; a row's ★ is starred from the keyboard with F, and stays a mouse button.
    expect(screen.queryByRole("menuitem", { name: "Star GPT-5.6 Sol", hidden: true })).toBeNull();
    fireEvent.keyDown(sol, { key: "f" });
    expect(screen.getByRole("button", { name: "Unstar GPT-5.6 Sol", hidden: true }).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(sol);
    fireEvent.keyDown(sol, { key: "ArrowDown" });
    const astra = screen.getByRole("menuitemradio", { name: "GPT-6 Astra", hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(astra));
    fireEvent.keyDown(astra, { key: "Enter" });
    expect(vi.mocked(refreshModels)).toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(shownModel()).toBe("GPT-6 Astra");
    fireEvent.keyDown(button, { key: " " });
    const reopened = await screen.findByRole("menu");
    const extraHigh = await within(within(reopened).getByTestId("model-picker-effort")).findByRole("menuitemradio", { name: "Extra high", hidden: true });
    extraHigh.focus();
    fireEvent.keyDown(extraHigh, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect((await startIssue()).tab).toMatchObject({ model: "gpt-6-astra", effort: "xhigh" });
  });

  it("revalidates after the model catalog refreshes", async () => {
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-6-astra" }, lastEffort: { codex: "xhigh" } });
    const view = await openIssue(provider);
    catalog.models = models.filter((m) => m.id !== "gpt-6-astra");
    view.rerender(<IssuesView />);
    expect(shownModel()).toBe("GPT-5.6 Sol");
    expect(shownEffort()).toBe("High");
    expect((await startIssue()).tab).toMatchObject({ model: "gpt-5.6-sol", effort: "high" });
  });

  it("uses the agent default without leaking stale choices when no models are listed", async () => {
    catalog.models = [];
    setPrefs({ lastAgent: "codex", lastModel: { codex: "opus" }, lastEffort: { codex: "max" } });
    await openIssue(provider);
    expect(shownModel()).toBe("Codex");
    expect(shownEffort()).toBeNull();
    expect((await startIssue()).tab).toMatchObject({ harness: "codex", model: "", effort: null });
  });
});

describe.each(["github", "linear"] as const)("the %s issue's discussion", (provider) => {
  const comments = [
    { id: "c1", author: { id: "alex", name: "alex", login: "alex" }, body: "Seen it on staging too.", createdAt: "2026-09-01T12:00:00Z", viewerCanEdit: false, viewerCanDelete: false },
    { id: "c2", author: { id: "sam", name: "sam", login: "sam" }, body: "I'll take it.", createdAt: "2026-09-01T13:00:00Z", viewerCanEdit: true, viewerCanDelete: true },
  ];
  function withComments(answer: () => unknown) {
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "issue_comments" ? answer() : backend(command, args)));
  }

  it("shows the comments under the description and sends them to the agent", async () => {
    withComments(() => ({ comments, nextCursor: null }));
    const onCreated = vi.fn();
    await openIssue(provider, onCreated);
    const thread = await screen.findByRole("region", { name: "Comments" });
    await within(thread).findByText("Seen it on staging too.");
    expect(invoke).toHaveBeenCalledWith("issue_comments", { projectPath: "/repo", provider, id: provider === "github" ? "11" : "linear-1", cursor: null });
    await startIssue();
    const issue = provider === "github" ? issues[0] : linearIssues[0];
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    // The thread the pane read is the one sent: it is not read again.
    expect(invoke.mock.calls.filter(([command]) => command === "issue_comments")).toHaveLength(1);
    const prompt = onCreated.mock.calls[0][2] as string;
    expect(prompt.startsWith(issuePrompt(issue, comments))).toBe(true);
    expect(prompt).toContain("First issue body.\n\n## Comments\n\n**alex** (2026-09-01):\nSeen it on staging too.\n\n**sam** (2026-09-01):\nI'll take it.");
  });

  it("keeps the description when the comments cannot be read, and starts the session without them", async () => {
    withComments(() => Promise.reject({ kind: "network", message: "Couldn't reach the provider. Check your connection, then try again." }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const onCreated = vi.fn();
    await openIssue(provider, onCreated);
    const thread = await screen.findByRole("region", { name: "Comments" });
    expect((await within(thread).findByRole("alert")).textContent).toContain("Couldn't reach the provider.");
    expect(screen.getByText("First issue body.")).toBeTruthy();
    await startIssue();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(onCreated.mock.calls[0][2]).toContain(issuePrompt(provider === "github" ? issues[0] : linearIssues[0]));
    // With no thread on screen it is read once more, before the session is made.
    const commands = invoke.mock.calls.map(([command]) => command);
    expect(commands.filter((command) => command === "issue_comments")).toHaveLength(2);
    expect(commands.lastIndexOf("issue_comments")).toBeLessThan(commands.indexOf("create_session"));
    logged.mockRestore();
  });

  it("shows nothing of the last issue's thread while the next one's is read", async () => {
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "issue_comments") return backend(command, args);
      return args?.id === (provider === "github" ? "11" : "linear-1") ? { comments, nextCursor: null } : new Promise(() => undefined);
    });
    await openIssue(provider);
    await screen.findByText("Seen it on staging too.");
    fireEvent.click(screen.getByText("Repair session target"));
    expect(screen.queryByText("Seen it on staging too.")).toBeNull();
    expect(await screen.findByText("Loading comments…")).toBeTruthy();
  });
});

describe("assignees", () => {
  let tracker: IssueOpsMock;
  const kim = () => tracker.viewer.github;
  // A list row as `issues_list` gives it: the issue without its details.
  const row = (issue: IssueDetails) => {
    const { provider, id, identifier, number, title, url, state, stateType, labels, assignee, assignees, updatedAt } = issue;
    return { provider, id, identifier, number, title, url, state, stateType, labels, assignee, assignees, updatedAt };
  };

  beforeEach(() => {
    forgetIssueViewers();
    tracker = createIssueOpsMock();
    const others = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "issues_list") {
        const all = [...tracker.issues.values()].map((entry) => entry.issue).filter((issue) => issue.provider === args?.provider);
        const filter = args?.filter as { assignee?: { kind: string } | null };
        return all.filter((issue) => filter.assignee?.kind !== "me" || issue.assignees.some((person) => person.id === tracker.viewer[issue.provider].id)).map(row);
      }
      return tracker.handle(command, args) ?? others(command, args);
    });
  });

  it("shows every assignee on the row and in the header, and a change on both", async () => {
    render(<IssuesView />);
    const listed = (await screen.findByText("Repair the login timeout")).closest("button")!;
    expect(within(listed).getByRole("img", { name: "sam, alex" })).toBeTruthy();

    fireEvent.click(listed);
    const header = await screen.findByRole("button", { name: "Assignees: sam, alex" });
    fireEvent.click(header);
    fireEvent.click(await screen.findByRole("option", { name: "kim" }));
    await screen.findByRole("button", { name: "Assignees: sam, alex, kim" });
    expect(within(listed).getByRole("img", { name: "sam, alex, kim" })).toBeTruthy();
    expect(tracker.issue("github", "41").assignees.map((person) => person.id)).toEqual(["sam", "alex", "kim"]);
  });

  it("keeps a row assigned away from the reader in the Assigned to me list, marked, until the list is read again", async () => {
    tracker.issue("github", "41").assignees = [tracker.options.github.members[0], kim()];
    render(<IssuesView />);
    await chooseAssignee("Me");
    await waitFor(() => expect(invoke.mock.calls.some(([command, args]) => command === "issues_list" && (args as { filter: IssueFilter }).filter.assignee?.kind === "me")).toBe(true));
    const listed = (await screen.findByText("Repair the login timeout")).closest("button")!;
    fireEvent.click(listed);
    fireEvent.click(await screen.findByRole("button", { name: "Assignees: sam, kim" }));

    fireEvent.click(await screen.findByRole("option", { name: "kim" }));
    await screen.findByRole("button", { name: "Assignees: sam" });
    expect(within(listed).getByText("No longer assigned to you")).toBeTruthy();

    // Taking it back unmarks it.
    fireEvent.click(screen.getByRole("button", { name: "Assign to me" }));
    await screen.findByRole("button", { name: "Assignees: sam, kim" });
    expect(within(listed).queryByText("No longer assigned to you")).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: "kim" }));
    await within(listed).findByText("No longer assigned to you");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    // The open issue stays on the right; its row has left the list.
    await waitFor(() => expect(listed.isConnected).toBe(false));
    expect(screen.queryByText("No longer assigned to you")).toBeNull();
  });

  /** Holds the first call of `command` (or every one) until the returned function is called. */
  function hold(command: string, every = false) {
    const answer = invoke.getMockImplementation()!;
    const releases: (() => void)[] = [];
    invoke.mockImplementation((name: string, args?: Record<string, unknown>) => {
      if (name !== command || (!every && releases.length)) return answer(name, args);
      // What the provider held when the call was made, answered late.
      const then = answer(name, args);
      return new Promise((resolve) => releases.push(() => resolve(then)));
    });
    return () => waitFor(() => expect(releases.length).toBeGreaterThan(0)).then(() => act(async () => releases.forEach((release) => release())));
  }

  it("shows a write made before the issue's details came, and keeps it over their late answer", async () => {
    const release = hold("issue_details");
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Repair the login timeout"));
    fireEvent.click(await screen.findByRole("button", { name: "Assignees: sam, alex" }));
    fireEvent.click(await screen.findByRole("option", { name: "kim" }));
    await screen.findByRole("button", { name: "Assignees: sam, alex, kim" });

    await release();
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(screen.getByRole("button", { name: "Assignees: sam, alex, kim" })).toBeTruthy();
  });

  it("marks a row assigned away from the reader once who the reader is comes", async () => {
    tracker.issue("github", "41").assignees = [tracker.options.github.members[0], kim()];
    const release = hold("issue_viewer", true);
    render(<IssuesView />);
    await chooseAssignee("Me");
    // Let the debounced filtered read arrive before editing its row.
    await waitFor(() => expect(invoke.mock.calls.some(([command, args]) => command === "issues_list" && (args as { filter: IssueFilter }).filter.assignee?.kind === "me")).toBe(true));
    const listed = (await screen.findByText("Repair the login timeout")).closest("button")!;
    fireEvent.click(listed);
    fireEvent.click(await screen.findByRole("button", { name: "Assignees: sam, kim" }));
    fireEvent.click(await screen.findByRole("option", { name: "kim" }));
    await screen.findByRole("button", { name: "Assignees: sam" });
    expect(within(listed).queryByText("No longer assigned to you")).toBeNull();

    await release();
    expect(await within(listed).findByText("No longer assigned to you")).toBeTruthy();
  });
});

describe("who is working on an issue (#441)", () => {
  const NOW = Date.now();
  // Work is matched by the repository an issue lives in, so these rows have real addresses.
  const REPO = "https://github.com/terminalx-ai/raccoon";
  const listed = issues.map((issue) => ({ ...issue, url: `${REPO}/issues/${issue.id}` }));
  const claim = (patch: Record<string, unknown>) => ({
    scope: "github.com/terminalx-ai/raccoon",
    issue: { provider: "github", id: "11", identifier: "#11" },
    person: { name: "Alice", you: false },
    title: "Alice's session",
    branch: "alice/11-login",
    state: "working",
    cloud: false,
    live: true,
    since: NOW - 60 * 60 * 1000,
    lastActiveAt: NOW - 60 * 1000,
    refreshedAt: NOW - 10 * 1000,
    ...patch,
  });
  const localSession = (patch: Record<string, unknown> = {}) => ({
    id: "local-12",
    projectPath: "/repo",
    cwd: "/repo/.raccoon/worktrees/12-repair",
    branch: "raccoon/12-repair",
    worktreeRemoved: false,
    issue: { provider: "github", id: "12", identifier: "#12", title: "Repair session target", url: `${REPO}/issues/12` },
    title: "#12 Repair session target",
    created: new Date(NOW - 30 * 60 * 1000).toISOString(),
    modified: new Date(NOW - 60 * 1000).toISOString(),
    archived: false,
    pinned: false,
    tabs: [],
    ...patch,
  });
  let claims: unknown = { available: true, now: NOW, liveForSeconds: 300, claims: [] };
  beforeEach(() => {
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [] };
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "work_claims_list") return claims;
      if (command === "issues_list" && args?.provider === "github") return listed;
      if (command === "issue_details" && args?.provider === "github") return listed.find((issue) => issue.id === args?.id);
      return base(command, args);
    });
  });
  afterEach(() => {
    (sessionStore as { sessions: unknown[] }).sessions = [];
    vi.useRealTimers();
  });
  const row = async (title: string) => (await screen.findByText(title)).closest("button")!;

  it("shows a teammate, the reader's other machine and this Mac on their rows", async () => {
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({}), claim({ issue: { provider: "github", id: "12", identifier: "#12" }, person: { name: "Me", you: true }, device: { id: "studio", label: "Studio" }, sessionId: "s9" })] };
    (sessionStore as { sessions: unknown[] }).sessions = [localSession()];
    render(<IssuesView />);
    expect(await within(await row("Fix login timeout")).findByText("Alice · working")).toBeTruthy();
    const second = await row("Repair session target");
    // Another of the reader's machines comes first, and this Mac is the "+1".
    expect(await within(second).findByText("You · on Studio")).toBeTruthy();
    expect(within(second).getByText("+1")).toBeTruthy();
    const [, args] = invoke.mock.calls.find(([command]) => command === "work_claims_list") as [string, { projectPath: string; provider: string; issueUrls: string[] }];
    expect(args).toEqual({ projectPath: "/repo", provider: "github", issueUrls: [`${REPO}/issues/11`, `${REPO}/issues/12`] });
  });

  it("never shows another repository's issue of the same number as this one", async () => {
    // A session of another project, on other/repo#12, working now; and a teammate on other/repo#11.
    (sessionStore as { sessions: unknown[] }).sessions = [
      localSession({ id: "elsewhere", projectPath: "/other", issue: { provider: "github", id: "12", identifier: "#12", title: "Theirs", url: "https://github.com/other/repo/issues/12" }, tabs: [{ id: "t", harness: "claude", status: "in_progress", created: "", modified: "" }] }),
    ];
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({ scope: "github.com/other/repo" })] };
    render(<IssuesView />);
    const second = await row("Repair session target");
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "work_claims_list")).toBe(true));
    expect(within(second).queryByTestId("issue-work-chip")).toBeNull();
    expect(within(await row("Fix login timeout")).queryByTestId("issue-work-chip")).toBeNull();
    // Nor does starting a session on #12 here warn about it.
    fireEvent.click(second);
    await screen.findByText("Second issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
    expect(screen.queryByTestId("taken-issue-warning")).toBeNull();
  });

  it("shows work that starts elsewhere without a refresh", async () => {
    timerSpy?.mockRestore();
    timerSpy = null;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<IssuesView />);
    const listed = await row("Fix login timeout");
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "work_claims_list")).toBe(true));
    expect(within(listed).queryByText("Alice · working")).toBeNull();
    claims = { available: true, now: Date.now(), liveForSeconds: 300, claims: [claim({})] };
    await act(async () => void (await vi.advanceTimersByTimeAsync(21 * 1000)));
    expect(await within(listed).findByText("Alice · working")).toBeTruthy();
  });

  it("warns before a session starts on an issue someone works on, and starts it anyway when asked", async () => {
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({})] };
    render(<IssuesView />);
    fireEvent.click(await row("Fix login timeout"));
    await screen.findByText("First issue body.");
    expect(await screen.findByTestId("issue-work-panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    const warning = await screen.findByTestId("taken-issue-warning");
    expect(warning.textContent).toMatch(/^Alice has been working on this since .+, on branch alice\/11-login\.$/);
    // Not on this Mac: there is no session here to open.
    expect(screen.queryByRole("button", { name: "Open the existing session" })).toBeNull();
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Start anyway" }));
    await waitFor(() => expect(noteSessionStarted).toHaveBeenCalledWith("session-1", "tab-1", "claude", "#11 Fix login timeout"));
    expect(selectSession).not.toHaveBeenCalled();
    expect(screen.getByTestId("issue-detail").textContent).toContain("First issue body.");
  });

  const HELD = "Another computer or cloud machine is working on this since 2026-12-24 10:05 UTC.";
  /** What the account service answers when this computer asks for a ticket. */
  const ticketIs = (answer: () => Promise<string | null>) => {
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "ticket_claim_take" ? answer() : base(command, args)));
  };
  const calls = (name: string) => invoke.mock.calls.filter(([command]) => command === name);

  it("asks for the ticket first, and leaves it to the person when another computer or a cloud machine has it", async () => {
    ticketIs(async () => HELD);
    render(<IssuesView />);
    fireEvent.click(await row("Fix login timeout"));
    await screen.findByText("First issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect((await screen.findByTestId("taken-issue-warning")).textContent).toBe(HELD);
    expect(calls("create_session")).toHaveLength(0);
    // Which ticket, and nothing of what is written on it but its title, which stays on this computer.
    expect(calls("ticket_claim_take")[0][1]).toEqual({ issue: { provider: "github", id: "11", identifier: "#11", title: "Fix login timeout", url: `${REPO}/issues/11` } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("taken-issue-warning")).toBeNull());
    expect(calls("create_session")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start anyway" }));
    await waitFor(() => expect(calls("create_session")).toHaveLength(1));
    expect(screen.queryByTestId("taken-issue-warning")).toBeNull();
  });

  it("starts as before when nobody has the ticket or the question fails", async () => {
    for (const answer of [async () => null, async () => Promise.reject(new Error("offline"))]) {
      invoke.mockClear();
      ticketIs(answer);
      const view = render(<IssuesView />);
      fireEvent.click(await row("Fix login timeout"));
      await screen.findByText("First issue body.");
      fireEvent.click(screen.getByRole("button", { name: "Start session" }));
      await waitFor(() => expect(calls("create_session")).toHaveLength(1));
      expect(screen.queryByTestId("taken-issue-warning")).toBeNull();
      view.unmount();
    }
  });

  it("keeps an Orchestrate start's choice through the warning (PRO-337)", async () => {
    const { noteExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");
    const { PLAN_A_RUN_PROMPT } = await import("@/lib/orchestrateStart");
    noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: true });
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({})] };
    const onCreated = vi.fn();
    render(<IssuesView onCreated={onCreated} />);
    fireEvent.click(await row("Fix login timeout"));
    await screen.findByText("First issue body.");
    expect(await screen.findByTestId("issue-work-panel")).toBeTruthy();
    openOptions();
    fireEvent.click(screen.getByRole("button", { name: "Plan a run" }));
    await screen.findByTestId("taken-issue-warning");
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Start anyway" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ orchestrate: true }) });
    expect(onCreated.mock.calls[0][2].endsWith(PLAN_A_RUN_PROMPT)).toBe(true);
    resetExperimentalSettingsForTests();
  });

  it("offers this Mac's session instead, and starts nothing on Cancel", async () => {
    (sessionStore as { sessions: unknown[] }).sessions = [localSession({ tabs: [{ id: "t", harness: "claude", status: "in_progress", created: "", modified: "" }] })];
    render(<IssuesView />);
    fireEvent.click(await row("Repair session target"));
    await screen.findByText("Second issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect((await screen.findByTestId("taken-issue-warning")).textContent).toMatch(/^You have been working on this on this computer since .+, on branch raccoon\/12-repair\.$/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("taken-issue-warning")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open the existing session" }));
    expect(vi.mocked(selectSession)).toHaveBeenCalledWith("local-12");
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("opens newer issue work ahead of its older pipeline, excluding the newer reviewer", async () => {
    pipelineStore.pipelines = [pipelineOf(listed[1], { author: { sessionId: "local-12", tabId: "author-tab" }, reviewer: { sessionId: "reviewer", tabId: "reviewer-tab" } })];
    (sessionStore as { sessions: unknown[] }).sessions = [
      localSession(),
      localSession({ id: "new-work", created: new Date(NOW).toISOString() }),
      localSession({ id: "reviewer", created: new Date(NOW + 1000).toISOString() }),
    ];
    render(<IssuesView />);
    fireEvent.click(await row("Repair session target"));
    await screen.findByText("Second issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(selectSession).toHaveBeenCalledWith("new-work");
  });

  it("keeps a newer pipeline author eligible when its session has no issue metadata", async () => {
    pipelineStore.pipelines = [pipelineOf(listed[1], { author: { sessionId: "author", tabId: "author-tab" }, reviewer: { sessionId: "reviewer", tabId: "reviewer-tab" } })];
    (sessionStore as { sessions: unknown[] }).sessions = [
      localSession(),
      localSession({ id: "author", issue: null, created: new Date(NOW).toISOString() }),
      localSession({ id: "reviewer", created: new Date(NOW + 1000).toISOString() }),
    ];
    render(<IssuesView />);
    fireEvent.click(await row("Repair session target"));
    await screen.findByText("Second issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(selectSession).toHaveBeenCalledWith("author");
  });

  it("hides the issues someone works on, or shows only the reader's", async () => {
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({})] };
    // The reader's own session on #12 was a while ago: theirs, but nobody works on it now.
    (sessionStore as { sessions: unknown[] }).sessions = [localSession({ modified: new Date(NOW - 3 * 60 * 60 * 1000).toISOString() })];
    render(<IssuesView />);
    await within(await row("Fix login timeout")).findByText("Alice · working");
    const choose = async (label: string) => {
      await openFilter("Working on it");
      fireEvent.click(await screen.findByRole("radio", { name: label }));
      await closeFilter();
    };
    await choose("Nobody yet");
    await waitFor(() => expect(screen.queryByText("Fix login timeout")).toBeNull());
    expect(screen.getByText("Repair session target")).toBeTruthy();
    await choose("Me");
    expect(screen.queryByText("Fix login timeout")).toBeNull();
    expect(screen.getByText("Repair session target")).toBeTruthy();
    await choose("Anyone or nobody");
    expect(await screen.findByText("Fix login timeout")).toBeTruthy();
  });

  it("moves with Up and Down only through the rows a work filter leaves shown", async () => {
    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({})] };
    (sessionStore as { sessions: unknown[] }).sessions = [localSession({ modified: new Date(NOW - 3 * 60 * 60 * 1000).toISOString() })];
    render(<IssuesView />);
    await within(await row("Fix login timeout")).findByText("Alice · working");
    const view = screen.getByTestId("issues-view");
    const current = () => screen.getAllByRole("button").find((button) => button.getAttribute("aria-current") === "true")?.textContent ?? "";
    const listedRow = (title: string) => screen.getAllByRole("button").find((button) => button.closest("ul") && button.textContent?.includes(title));
    const choose = async (label: string) => {
      await openFilter("Working on it");
      fireEvent.click(await screen.findByRole("radio", { name: label }));
      await closeFilter();
    };
    // #11, Alice's, is hidden by both: Down opens #12, the first row shown, and Up has nowhere above it to go.
    for (const label of ["Nobody yet", "Me"]) {
      await choose(label);
      await waitFor(() => expect(listedRow("Fix login timeout")).toBeUndefined());
      view.focus();
      fireEvent.keyDown(view, { key: "ArrowDown" });
      await waitFor(() => expect(current()).toContain("Repair session target"));
      expect(document.activeElement).toBe(listedRow("Repair session target"));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(current()).toContain("Repair session target");
      expect(document.activeElement).toBe(listedRow("Repair session target"));
    }
    expect(invoke.mock.calls.some(([command, args]) => command === "issue_details" && (args as { id?: string })?.id === "11")).toBe(false);
  });

  it("shows this Mac only, and says so, while signed out", async () => {
    claims = { available: false, reason: "signed_out", now: NOW, liveForSeconds: 300, claims: [] };
    (sessionStore as { sessions: unknown[] }).sessions = [localSession()];
    render(<IssuesView />);
    expect(await within(await row("Repair session target")).findByText("You · this computer")).toBeTruthy();
    expect((await screen.findByTestId("issues-work-note")).textContent).toMatch(/^Sign in to see work on your other machines/);
  });

  it("explains missing server support and recovers remote work on the next visible refresh (#642)", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    claims = { available: false, reason: "unsupported", now: NOW, liveForSeconds: 300, claims: [] };
    (sessionStore as { sessions: unknown[] }).sessions = [localSession()];
    render(<IssuesView />);
    expect(await within(await row("Repair session target")).findByText("You · this computer")).toBeTruthy();
    expect((await screen.findByTestId("issues-work-note")).textContent).toContain("your account service has not reported support for it");
    const first = await row("Fix login timeout");
    fireEvent.click(first);
    const detail = within(screen.getByTestId("issue-detail"));
    expect(await detail.findByText(/your account service has not reported support for it/)).toBeTruthy();
    const startCard = within(detail.getByTestId("issue-start-card"));
    expect(startCard.getByTestId("agent-menu")).toBeTruthy();
    expect(startCard.getByRole("button", { name: "Start session" })).toBeTruthy();
    expect(startCard.queryByText(/your account service has not reported support for it/)).toBeNull();

    claims = { available: true, now: NOW, liveForSeconds: 300, claims: [claim({ person: { name: "Me", you: true }, device: { id: "studio", label: "Studio" }, sessionId: "s9" })] };
    fireEvent(document, new Event("visibilitychange"));
    expect(await within(first).findByText("You · on Studio")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("issues-work-note")).toBeNull());
    expect((await detail.findByTestId("issue-worker")).textContent).toContain("You · Studio");
    expect(detail.queryByText(/your account service has not reported support for it/)).toBeNull();
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    visibility.mockRestore();
  });
});

const { noteExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");
const { useRunViewShown, showRunView } = await import("@/lib/orchestration");
const { PLAN_A_RUN_PROMPT } = await import("@/lib/orchestrateStart");

describe("Orchestrate on an issue (PRO-337)", () => {
  const RunShown = () => <output data-testid="run-shown">{String(useRunViewShown("session-1"))}</output>;
  const runsOn = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: on });
  const orchestrate = () => screen.queryByRole("button", { name: "Plan a run" });
  async function open(provider: "github" | "linear", onCreated = vi.fn()) {
    setPrefs({ issueProvider: provider });
    const view = render(<><IssuesView onCreated={onCreated} /><RunShown /></>);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    return { onCreated, view };
  }

  beforeEach(() => {
    resetExperimentalSettingsForTests();
    showRunView("session-1", false);
  });
  afterEach(() => resetExperimentalSettingsForTests());

  it.each(["github", "linear"] as const)("is offered with Start session's options for a local git project's %s issue only while Orchestration runs is on", async (provider) => {
    runsOn(true);
    const on = await open(provider);
    const row = screen.getByTestId("issue-start-card");
    openOptions();
    expect(within(row).getByRole("button", { name: "Plan a run" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Start session" })).toBeTruthy();
    on.view.unmount();

    runsOn(false);
    const off = await open(provider);
    openOptions();
    expect(orchestrate()).toBeNull();
    expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
    off.view.unmount();

    // A folder has no git for the workers' worktrees: hidden, not disabled. (Only Linear lists a folder's issues.)
    if (provider === "linear") {
      runsOn(true);
      sessionStore.projects = [{ path: "/repo", name: "Raccoon", kind: "folder" }];
      await open(provider);
      expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
      expect(orchestrate()).toBeNull();
    }
  });

  it.each(["github", "linear"] as const)("starts the %s issue's session as Start session does, marked to ask first, its first prompt ending with the plan-a-run request, on the Run tab", async (provider) => {
    runsOn(true);
    const starts: { req: Record<string, unknown>; prompt: string; runShown: string | null }[] = [];
    for (const button of ["Start session", "Plan a run"]) {
      invoke.mockClear();
      startPipeline.mockClear();
      const { onCreated, view } = await open(provider);
      openOptions();
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
      const created = invoke.mock.calls.filter(([command]) => command === "create_session");
      expect(created).toHaveLength(1);
      // The same pipeline, started the same way: the project's default merges when green.
      expect(startPipeline).toHaveBeenCalledWith("session-1", "tab-1", true, {});
      starts.push({ req: (created[0][1] as { req: Record<string, unknown> }).req, prompt: onCreated.mock.calls[0][2], runShown: screen.getByTestId("run-shown").textContent });
      view.unmount();
    }
    const [plain, orchestrated] = starts;
    expect(plain.req.orchestrate).toBeUndefined();
    expect(orchestrated.req).toEqual({ ...plain.req, orchestrate: true });
    const issue = provider === "github" ? issues[0] : linearIssues[0];
    expect(plain.prompt).toBe(`${issuePrompt(issue)}\n\n${BRIEF}`);
    // One first prompt: the issue, the pipeline's brief, then the request. Nothing is sent after it.
    expect(orchestrated.prompt).toBe(`${issuePrompt(issue)}\n\n${BRIEF}\n\n${PLAN_A_RUN_PROMPT}`);
    expect(invoke.mock.calls.some(([command]) => command === "send_message")).toBe(false);
    expect([plain.runShown, orchestrated.runShown]).toEqual(["false", "true"]);
  });
});

// #980: an issue's session starts on the project's default account, or the one picked.
describe("agent accounts on an issue start", () => {
  const WORK = "0123456789abcdef";
  const account = (id: string, label: string) => ({ id, agent: "claude", kind: "subscription", label, email: null, plan: null, organization: null, local: id === "local", isDefault: id === "local", missing: false, addedAt: null });
  afterEach(() => { accountIndex.view = undefined; forgetAgentAccounts(); });
  const startIssue = async () => {
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    return async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start session" }));
      await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
      return (invoke.mock.calls.find(([command]) => command === "create_session") as [string, { req: Record<string, unknown> }])[1].req;
    };
  };

  it("names no account with only This Mac's login", async () => {
    forgetAgentAccounts();
    accountIndex.view = { agent: "claude", accounts: [account("local", "This Mac's login")], defaultAccount: "local", projectDefaults: {} };
    const start = await startIssue();
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "agent_accounts_list")).toBe(true));
    expect(screen.queryByTestId("agent-account")).toBeNull();
    expect(await start()).not.toHaveProperty("account");
  });

  it("preselects the project's default account and starts the issue's session on it", async () => {
    forgetAgentAccounts();
    accountIndex.view = { agent: "claude", accounts: [account("local", "This Mac's login"), account(WORK, "work@example.com · Max")], defaultAccount: "local", projectDefaults: { "/repo": WORK } };
    const start = await startIssue();
    await waitFor(() => expect(screen.getByTestId("agent-account").textContent).toBe("work@example.com · Max"));
    const req = await start();
    expect(req).toMatchObject({ title: "#11 Fix login timeout", account: WORK });
    expect(req.tab).not.toHaveProperty("account");
  });
});

describe("a read that fails (3.5)", () => {
  it("says the list could not be read, offers Retry, and does not claim there are no issues", async () => {
    setPrefs({ issueProvider: "github" });
    let fail = true;
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "issues_list" && fail ? Promise.reject(new Error("network down")) : backend(command, args)));
    render(<IssuesView onCreated={vi.fn()} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("network down");
    expect(screen.queryByText("No open issues match.")).toBeNull();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Fix login timeout")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["Linear", "Jira"])("takes down the GitHub list's error once %s, not connected yet, is chosen", async (tracker) => {
    setPrefs({ issueProvider: "github" });
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "issues_list") throw new Error("This project has no GitHub remote");
      if (command === "linear_status" || command === "jira_status") return { connected: false };
      return backend(command, args);
    });
    render(<IssuesView onCreated={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toContain("no GitHub remote");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Raccoon" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: `Connect ${tracker}…` }));
    await waitFor(() => expect(screen.queryByText(/no GitHub remote/)).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says an issue could not be read in its own pane, and reads it again on Retry", async () => {
    setPrefs({ issueProvider: "github" });
    let fail = true;
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "issue_details" && fail ? Promise.reject(new Error("timed out")) : backend(command, args)));
    render(<IssuesView onCreated={vi.fn()} />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    const alert = (await screen.findByText(/Couldn’t load this issue. timed out/)).closest("[role=alert]") as HTMLElement;
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("First issue body.")).toBeTruthy();
    expect(screen.queryByText(/Couldn’t load this issue/)).toBeNull();
  });

  it("reads the Linear teams again on Retry", async () => {
    setPrefs({ issueProvider: "linear" });
    let fail = true;
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "linear_teams" && fail ? Promise.reject(new Error("rate limited")) : backend(command, args)));
    render(<IssuesView onCreated={vi.fn()} />);
    const alert = (await screen.findByText(/Couldn’t read the Linear teams. rate limited/)).closest("[role=alert]") as HTMLElement;
    const reads = () => invoke.mock.calls.filter(([command]) => command === "linear_teams").length;
    const before = reads();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText(/Couldn’t read the Linear teams/)).toBeNull());
  });

  it("says when the project's GitHub repository could not be read, and reads it again on Retry", async () => {
    setPrefs({ issueProvider: "github" });
    let fail = true;
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "github_repo" && fail ? Promise.reject(new Error("git failed")) : backend(command, args)));
    render(<IssuesView onCreated={vi.fn()} />);
    const alert = (await screen.findByText(/Couldn’t read this project’s GitHub repository. git failed/)).closest("[role=alert]") as HTMLElement;
    const reads = () => invoke.mock.calls.filter(([command]) => command === "github_repo").length;
    const before = reads();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText(/Couldn’t read this project’s GitHub repository/)).toBeNull());
  });

  it("a session that failed to start offers Dismiss, not a Retry that would only re-read the list", async () => {
    setPrefs({ issueProvider: "github" });
    const backend = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => (command === "create_session" ? Promise.reject(new Error("no worktree")) : backend(command, args)));
    render(<IssuesView onCreated={vi.fn()} />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    const alert = (await screen.findByText(/no worktree/)).closest("[role=alert]") as HTMLElement;
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/no worktree/)).toBeNull();
  });
});

describe("Jira on the Issues page", () => {
  const jiraIssue = { ...issues[0], provider: "jira" as const, id: "ENG-42", identifier: "ENG-42", number: 42, url: "https://acme.atlassian.net/browse/ENG-42", state: "In Progress", labels: [], body: undefined, priorityName: "High" };
  const providers = () => within(screen.getByRole("radiogroup", { name: "Provider" })).queryAllByRole("radio").map((option) => option.textContent);
  function jiraBackend(connected: boolean, projects: { id: string; key: string; name: string }[] = []) {
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "jira_status") return connected ? { connected: true, site: "https://acme.atlassian.net", email: "kim@example.com", viewer: "Kim" } : { connected: false };
      if (command === "jira_projects") return projects;
      if (command === "issues_list" && args?.provider === "jira") return [jiraIssue];
      if (command === "issue_details" && args?.provider === "jira") return { ...jiraIssue, description: "From Jira.", priority: 2, capabilities: { workflowStates: true, closeReasons: false, priority: true, multiAssignee: false, maxAssignees: 1 } };
      if (command === "issue_comments" && args?.provider === "jira") return { comments: [], nextCursor: null };
      if (command === "issue_viewer" && args?.provider === "jira") return { id: "acc-1", name: "Kim" };
      return base(command, args);
    });
  }

  beforeEach(() => resetExperimentalSettingsForTests());
  afterEach(() => resetExperimentalSettingsForTests());

  it("gives a tracker its tab once it is connected, and a way to connect the others in the project menu", async () => {
    jiraBackend(true);
    const view = render(<IssuesView />);
    await screen.findByText("Fix login timeout");
    await waitFor(() => expect(providers()).toContain("Jira"));
    view.unmount();

    jiraBackend(false);
    render(<IssuesView />);
    await screen.findByText("Fix login timeout");
    await waitFor(() => expect(invoke.mock.calls.filter(([command]) => command === "jira_status").length).toBeGreaterThan(1));
    expect(screen.queryByRole("radio", { name: "Jira" })).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Raccoon" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Connect Jira…" }));
    expect(await screen.findByTestId("connect-jira")).toBeTruthy();
  });

  it("asks to connect Jira, then for the project, and shows a full read/write Jira issue with no GitHub pipeline", async () => {
    jiraBackend(false);
    setPrefs({ issueProvider: "jira" });
    const view = render(<IssuesView />);
    expect(await screen.findByTestId("connect-jira")).toBeTruthy();
    view.unmount();

    jiraBackend(true);
    render(<IssuesView />);
    expect(await screen.findByTestId("jira-needs-project")).toBeTruthy();
    expect(invoke.mock.calls.some(([command, args]) => command === "issues_list" && (args as { provider?: string }).provider === "jira")).toBe(false);
    const key = screen.getByRole("textbox", { name: "Jira project key" });
    fireEvent.change(key, { target: { value: "eng" } });
    fireEvent.keyDown(key, { key: "Enter" });
    fireEvent.click(await screen.findByText("Fix login timeout"));
    const listed = invoke.mock.calls.filter(([command, args]) => command === "issues_list" && (args as { provider?: string }).provider === "jira");
    expect((listed.at(-1)![1] as { filter: IssueFilter }).filter.teamId).toBe("ENG");

    await screen.findByText("From Jira.");
    expect(screen.queryByTestId("issue-read-only-state")).toBeNull();
    expect(screen.getByRole("region", { name: "Comments" })).toBeTruthy();
    expect(screen.queryByText(MERGE_SWITCH)).toBeNull();
    expect((screen.getByRole("button", { name: "New issue" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(true));
    const req = (invoke.mock.calls.find(([command]) => command === "create_session")![1] as { req: { issue: { provider: string; identifier: string } } }).req;
    expect(req.issue).toMatchObject({ provider: "jira", identifier: "ENG-42" });
    expect(startPipeline).not.toHaveBeenCalled();
  });

  it("offers Pipeline settings in the issue header menu and keeps Comment disabled while empty", async () => {
    mockBackend();
    render(<IssuesView />);
    fireEvent.click(await screen.findByText("Fix login timeout"));
    await screen.findByText("First issue body.");

    // Comment button starts disabled while comment box is empty.
    const commentButton = screen.getByRole("button", { name: "Comment" }) as HTMLButtonElement;
    expect(commentButton.disabled).toBe(true);

    // Issue header menu contains Pipeline settings, with no inline rule checkboxes on the pane.
    expect(screen.queryByRole("switch", { name: "Reproduce bugs first" })).toBeNull();
    const menuTrigger = screen.getByRole("button", { name: "Issue actions" });
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);
    const settingsItem = await screen.findByRole("menuitem", { name: "Pipeline settings" });
    fireEvent.click(settingsItem);
    expect(await screen.findByRole("switch", { name: "Reproduce bugs first" })).toBeTruthy();
  });
});
