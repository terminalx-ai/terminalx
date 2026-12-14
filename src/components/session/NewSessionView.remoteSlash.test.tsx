import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { HarnessInfo, Project } from "@/types/session";
import type { CloudProject } from "@/types/target";
import type { MachineDraft } from "./MachineNewSession";

const { invoke, machineDraft, cloudDraft, cloudClient, startInWorkspace, createMachineSession } = vi.hoisted(() => ({
  invoke: vi.fn(),
  machineDraft: { value: null as MachineDraft | null },
  cloudDraft: { value: null as { project: CloudProject | null; orgName: string; mayStart: boolean | null } | null },
  cloudClient: { value: null as WorkspaceRpcClient | null },
  startInWorkspace: vi.fn(),
  createMachineSession: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => vi.fn()) }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  NEW_SESSION_TARGET: "new-session",
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn() }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/dictation", () => ({ stopDictation: vi.fn() }));
vi.mock("@/lib/hotkeys", () => ({
  keycaps: () => [],
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [
    { id: "default", label: "Ask every time", hint: "" },
    { id: "plan", label: "Plan", hint: "Plan before editing" },
    { id: "bypassPermissions", label: "Bypass", hint: "" },
  ],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [
    { id: "opus", label: "Opus", harness: "claude", efforts: [], defaultEffort: null, isDefault: true },
  ],
}));
vi.mock("@/lib/dialogs", () => ({
  chooseMode: (_harness: string, mode: string, apply: (picked: string) => void) => apply(mode),
}));

const localProject = { path: "/repos/local", name: "local", kind: "git" } as Project;
const claudeHarness = { id: "claude", name: "Claude Code", available: true, installHint: "" } as HarnessInfo;

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({
    projects: [localProject],
    harnesses: [claudeHarness],
    selectedProject: localProject.path,
    workspaces: {},
    newSessionPreset: null,
    newSessionChat: false,
    newSessionSectionId: null,
    startFromRequest: 0,
  }),
  addProject: vi.fn(),
  clearNewSessionPreset: vi.fn(),
  createChat: vi.fn(),
  createQuickChat: vi.fn(),
  linkSessionIssue: vi.fn(),
  refreshHarnesses: vi.fn(),
  runNewSessionHere: vi.fn(),
  selectProject: vi.fn(),
  selectProjectInSidebar: vi.fn(),
  selectSession: vi.fn(),
  startCloudSessionIn: vi.fn(),
  startSessionIn: vi.fn(),
  upsertSession: vi.fn(),
}));
vi.mock("./CloudNewSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./CloudNewSession")>()),
  useCloudDraft: () => cloudDraft.value,
  useCloudProjectChoices: () => [],
  useCloudIdleOptions: () => null,
}));
vi.mock("./MachineNewSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./MachineNewSession")>()),
  useMachineDraft: () => machineDraft.value,
  useNewSessionSeed: () => null,
  MachineProjectMenu: () => <span data-testid="machine-project-menu" />,
  MachineBranchMenu: () => <span data-testid="machine-branch-menu" />,
  MachineFormLine: () => null,
  WhereMenu: () => null,
}));
vi.mock("@/lib/cloudModels", async (original) => ({
  ...(await original<typeof import("@/lib/cloudModels")>()),
  useCloudModelClient: () => cloudClient.value,
}));
vi.mock("@/lib/cloudNewSession", async (original) => ({
  ...(await original<typeof import("@/lib/cloudNewSession")>()),
  planCloudStart: () => ({ kind: "reuse", node: { key: "cloud:org-a:ws-1", item: { workspace: { id: "ws-1", orgId: "org-a", name: "byoc-box", state: "ready" } }, placedBy: "server" } }),
  startInWorkspace,
}));
vi.mock("@/lib/machineNewSession", async (original) => ({
  ...(await original<typeof import("@/lib/machineNewSession")>()),
  createMachineSession,
}));
vi.mock("@/lib/dataPrivacy", async (original) => ({
  ...(await original<typeof import("@/lib/dataPrivacy")>()),
  useDataPrivacy: () => ({ ready: true, enabled: false, managed: false }),
}));
vi.mock("@/lib/cloudCatalog", async (original) => ({
  ...(await original<typeof import("@/lib/cloudCatalog")>()),
  useCloudCatalog: () => ({ orgs: {} }),
}));

const { NewSessionView } = await import("./NewSessionView");
const { setPrefs } = await import("@/lib/prefs");
const { resetCloudComposer } = await import("@/lib/cloudComposer");
const { resetNewSessionFileCache } = await import("./useNewSessionPicker");
const { resetSnippetsCache } = await import("@/lib/snippets");

function makeFsClient() {
  const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "fs.list") {
      if (params?.path === "") {
        return {
          path: "",
          entries: [
            { name: "README.md", path: "README.md", kind: "file" },
            { name: "src", path: "src", kind: "directory" },
          ],
          truncated: false,
        };
      }
      if (params?.path === "src") {
        return {
          path: "src",
          entries: [{ name: "index.ts", path: "src/index.ts", kind: "file" }],
          truncated: false,
        };
      }
    }
    if (method === "runtime.agents") return { agents: [] };
    return {};
  });

  const makeScoped = (projectId?: string): WorkspaceRpcClient =>
    ({
      connection: { state: "connected" },
      hasCapability: (cap: string) => cap === "fs/1",
      call: (method: string, params?: Record<string, unknown>) =>
        call(method, projectId ? { ...params, projectId } : params),
      forProject: (nextProjectId: string) => makeScoped(nextProjectId),
      onState: () => () => {},
    }) as unknown as WorkspaceRpcClient;

  return { call, client: makeScoped() };
}

beforeEach(() => {
  resetCloudComposer();
  resetNewSessionFileCache();
  resetSnippetsCache();
  setPrefs({
    useWorktree: true,
    lastAgent: "claude",
    lastModel: { claude: "opus" },
    lastEffort: {},
    lastMode: "default",
    lastProject: null,
    promptSnippets: [{ id: "snip-1", name: "review-pr", keyword: "review-pr", text: "Review all changed files carefully" }],
  });
  invoke.mockReset();
  invoke.mockResolvedValue([]);
  startInWorkspace.mockReset();
  createMachineSession.mockReset();
  machineDraft.value = null;
  cloudDraft.value = null;
  cloudClient.value = null;
});

afterEach(() => {
  cleanup();
  setPrefs({ lastMode: "default", promptSnippets: [] });
});

describe("NewSessionView unified /, ;, and @ pickers on remote targets", () => {
  it("opens /, ;, and @ pickers on a paired SSH machine using the shared PickerMenu and project-scoped remote files", async () => {
    const { call, client } = makeFsClient();
    machineDraft.value = {
      machineId: "ssh-1",
      machine: null,
      name: "Dev Server",
      state: { state: "direct", route: "lan", since: Date.now(), rttMs: 5 } as unknown as MachineDraft["state"],
      client,
      projects: [{ projectId: "proj-1", name: "api", path: "/srv/api", kind: "git", archived: false } as MachineDraft["projects"][number]],
      project: { projectId: "proj-1", name: "api", path: "/srv/api", kind: "git", archived: false } as MachineDraft["projects"][number],
      missingProject: null,
      agents: [],
      harnesses: [claudeHarness],
    };

    render(<NewSessionView />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

    // `/` opens PickerMenu with /plan and saved snippets, hiding local-only /swarm.
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    expect(await screen.findByRole("option", { name: /\/plan/ })).toBeTruthy();
    expect(await screen.findByRole("option", { name: /\/review-pr/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /\/swarm/ })).toBeNull();

    // Selecting /plan switches permission mode to Plan and removes /plan token.
    fireEvent.mouseDown(screen.getByRole("option", { name: /\/plan/ }));
    await waitFor(() => expect(box.value).toBe(""));
    expect(screen.getByTestId("new-session-permission-mode").textContent).toContain("Plan");

    // `;` expands saved snippets even when local cwd is null.
    fireEvent.change(box, { target: { value: ";rev", selectionStart: 4 } });
    const snipOption = await screen.findByRole("option", { name: /;review-pr/ });
    fireEvent.mouseDown(snipOption);
    await waitFor(() => expect(box.value).toBe("Review all changed files carefully"));

    // `@` autocompletes real remote files from machine.client.forProject(projectId).
    fireEvent.change(box, { target: { value: "Inspect @ind", selectionStart: 12 } });
    const fileOption = await screen.findByRole("option", { name: "src/index.ts" });
    fireEvent.mouseDown(fileOption);
    await waitFor(() => expect(box.value).toBe("Inspect @src/index.ts "));
    expect(call).toHaveBeenCalledWith("fs.list", { path: "", projectId: "proj-1" });
    expect(call).toHaveBeenCalledWith("fs.list", { path: "src", projectId: "proj-1" });
  });

  it("opens /, ;, and @ pickers on a BYOC cloud workspace and handles /plan without creating a session", async () => {
    const { call, client } = makeFsClient();
    cloudClient.value = client;
    cloudDraft.value = {
      orgName: "Acme",
      mayStart: true,
      project: {
        key: "cloud:org-a:github.com/acme/api",
        orgId: "org-a",
        identity: "github.com/acme/api",
        fullName: "acme/api",
        selected: true,
        pinned: false,
        blank: false,
        workspaces: [],
      },
    };

    render(<NewSessionView />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

    // `/` opens PickerMenu on cloud workspaces with /plan and saved snippets.
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    expect(await screen.findByRole("option", { name: /\/plan/ })).toBeTruthy();
    expect(await screen.findByRole("option", { name: /\/review-pr/ })).toBeTruthy();

    // Submitting bare `/plan` switches mode to Plan without launching a cloud session.
    fireEvent.change(box, { target: { value: "/plan", selectionStart: 5 } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe(""));
    expect(screen.getByTestId("new-session-permission-mode").textContent).toContain("Plan");
    expect(startInWorkspace).not.toHaveBeenCalled();

    // `@` autocompletes real remote files from the connected cloud workspace.
    fireEvent.change(box, { target: { value: "Read @READ", selectionStart: 10 } });
    const readmeOption = await screen.findByRole("option", { name: "README.md" });
    fireEvent.mouseDown(readmeOption);
    await waitFor(() => expect(box.value).toBe("Read @README.md "));
    expect(call).toHaveBeenCalledWith("fs.list", { path: "" });
  });
  it("shows a known leading command as a chip, marks the query in the menu, and Backspace removes it", async () => {
    const { client } = makeFsClient();
    machineDraft.value = {
      machineId: "ssh-1",
      machine: null,
      name: "Dev Server",
      state: { state: "direct", route: "lan", since: Date.now(), rttMs: 5 } as unknown as MachineDraft["state"],
      client,
      projects: [{ projectId: "proj-1", name: "api", path: "/srv/api", kind: "git", archived: false } as MachineDraft["projects"][number]],
      project: { projectId: "proj-1", name: "api", path: "/srv/api", kind: "git", archived: false } as MachineDraft["projects"][number],
      missingProject: null,
      agents: [],
      harnesses: [claudeHarness],
    };

    render(<NewSessionView />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/pl", selectionStart: 3 } });
    const option = await screen.findByRole("option", { name: /\/plan/ });
    expect(option.querySelector("mark[data-picker-match]")?.textContent).toBe("pl");

    fireEvent.change(box, { target: { value: "/plan tidy up", selectionStart: 13 } });
    const chip = await screen.findByTestId("composer-command-chip");
    expect(chip.getAttribute("data-command-chip")).toBe("plan");
    expect(box.value).toBe("/plan tidy up");

    box.setSelectionRange(6, 6);
    fireEvent.keyDown(box, { key: "Backspace" });
    await waitFor(() => expect(box.value).toBe("tidy up"));
    expect(screen.queryByTestId("composer-command-chip")).toBeNull();
  });
});
