import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { HarnessInfo, Project } from "@/types/session";

const {
  openDialog,
  dropTarget,
  resumeHandlers,
  store,
  sessions,
  openProjectStart,
  projectStartDialogOpen,
  attachProject,
  openLocalProject,
} = vi.hoisted(() => ({
  openDialog: vi.fn(),
  dropTarget: { current: null as { onDragChange: (over: boolean, kind: string) => void; onDrop: (paths: string[]) => Promise<void> } | null },
  resumeHandlers: new Set<() => void>(),
  store: {
    harnesses: [] as HarnessInfo[],
    projects: [] as Project[],
    sessions: [] as unknown[],
    workspaces: {} as Record<string, unknown[]>,
    loaded: true,
    selectedProject: null as string | null,
    newSessionPreset: null,
    newSessionChat: false,
    newSessionSectionId: null,
    startFromRequest: 0,
    cloudSessionPreset: null,
    machineSessionPreset: null,
  },
  sessions: {
    addProject: vi.fn(),
    openNewSession: vi.fn(),
    startSessionIn: vi.fn(),
    refreshHarnesses: vi.fn(async () => {}),
    selectProject: vi.fn(async () => {}),
    selectProjectInSidebar: vi.fn(),
    clearNewSessionPreset: vi.fn(),
  },
  openProjectStart: vi.fn(),
  projectStartDialogOpen: vi.fn(() => false),
  attachProject: vi.fn(),
  openLocalProject: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/lib/fileDrop", () => ({
  registerFileDropTarget: (target: { onDragChange: (over: boolean, kind: string) => void; onDrop: (paths: string[]) => Promise<void> }) => {
    dropTarget.current = target;
    return () => {
      if (dropTarget.current === target) dropTarget.current = null;
    };
  },
}));
vi.mock("@/lib/appResume", () => ({
  onAppResume: (fn: () => void) => {
    resumeHandlers.add(fn);
    return () => resumeHandlers.delete(fn);
  },
}));
vi.mock("@/lib/projectStart", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projectStart")>();
  return {
    ...actual,
    attachProject,
    openLocalProject,
    openProjectStart,
    projectStartDialogOpen,
  };
});
vi.mock("@/lib/sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessions")>();
  return {
    ...actual,
    ...sessions,
    useSessionStore: () => store,
  };
});

const { StartScreen } = await import("./StartScreen");
const { setPrefs } = await import("@/lib/prefs");
const { resetQuickSetupForTests, setupGuideUp } = await import("@/lib/quickSetup");
const { invoke } = await import("@tauri-apps/api/core");

const caps = { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
const harness = (id: string, name: string, available = true): HarnessInfo => ({
  id,
  name,
  binary: id,
  available,
  installable: true,
  installHint: `install ${id}`,
  installUrl: `https://example.com/${id}`,
  caps,
});

beforeEach(() => {
  vi.clearAllMocks();
  resumeHandlers.clear();
  dropTarget.current = null;
  resetQuickSetupForTests();
  // The guide has had its turn: these are about Home itself.
  setPrefs({ onboardingStatus: "dismissed" });
  projectStartDialogOpen.mockReturnValue(false);
  vi.mocked(invoke).mockImplementation(async () => null);
  store.harnesses = [harness("claude", "Claude Code", true)];
  store.projects = [];
  store.sessions = [];
  store.workspaces = {};
  attachProject.mockResolvedValue({ path: "/tmp/repo", name: "repo" });
  openLocalProject.mockResolvedValue({ path: "/tmp/repo", name: "repo" });
});
afterEach(cleanup);

const renderStart = (onOpenSettings = vi.fn()) =>
  render(<TooltipProvider><StartScreen onOpenSettings={onOpenSettings} /></TooltipProvider>);

describe("the unified Home / Start screen", () => {
  it("renders the calm emblem, heading, top radial glow, and bottom-pinned 2-layer composer with Add project when 0 projects exist", () => {
    renderStart();
    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("home-radial-glow")).toBeNull();
    expect(screen.getByTestId("home-emblem")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "What should we build today?" })).toBeTruthy();
    expect(screen.getByTestId("project-chip").textContent).toContain("Add project");
    expect(screen.getByPlaceholderText("Ask anything, @ to mention, / for actions")).toBeTruthy();
    expect(screen.queryByTestId("new-session-footer")).toBeNull();
  });

  it("shows the active project in the tray pill and opens project-onboarding flows from the dropdown", async () => {
    store.projects = [{ path: "/tmp/demo", name: "demo", kind: "git" } as Project];
    renderStart();
    const projectBtn = screen.getByTestId("project-chip");
    expect(projectBtn.textContent).toContain("demo");

    fireEvent.click(projectBtn);
    const addLocal = await screen.findByRole("menuitem", { name: "Add a project…" });
    fireEvent.click(addLocal);
    expect(openLocalProject).toHaveBeenCalledTimes(1);

    fireEvent.click(projectBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open GitHub project…" }));
    expect(openProjectStart).toHaveBeenCalledWith("github");

    fireEvent.click(projectBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quick start…" }));
    expect(openProjectStart).toHaveBeenCalledWith("quick");
  });

  it("opens a folder dropped anywhere on Home and rejects non-directory drops", async () => {
    renderStart();
    await act(async () => {
      await dropTarget.current?.onDrop(["/tmp/dropped-repo"]);
    });
    expect(attachProject).toHaveBeenCalledWith("/tmp/dropped-repo");

    attachProject.mockRejectedValueOnce(new Error("Not a directory: /tmp/file.txt"));
    await act(async () => {
      await dropTarget.current?.onDrop(["/tmp/file.txt"]);
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Drop a folder to open it as a project.");
  });

  it("ignores folder drops while a project-start dialog is open", async () => {
    projectStartDialogOpen.mockReturnValue(true);
    renderStart();
    await act(async () => {
      await dropTarget.current?.onDrop(["/tmp/ignored"]);
    });
    expect(attachProject).not.toHaveBeenCalled();
  });

  it("exposes Manage agents and Keyboard shortcuts inside the + popover menu", async () => {
    const onOpenSettings = vi.fn();
    renderStart(onOpenSettings);

    fireEvent.click(screen.getByTestId("new-session-add-context"));
    fireEvent.click(await screen.findByRole("button", { name: "Manage agents" }));
    expect(onOpenSettings).toHaveBeenCalledWith("agents");

    fireEvent.click(screen.getByTestId("new-session-add-context"));
    fireEvent.click(await screen.findByRole("button", { name: "Keyboard shortcuts" }));
    expect(onOpenSettings).toHaveBeenCalledWith("shortcuts");
  });

  it("lists recent projects under the composer and opens one with a click", async () => {
    store.projects = [
      { path: "/tmp/older", name: "older", kind: "git", lastOpened: "2026-11-01T00:00:00Z" } as Project,
      { path: "/tmp/newer", name: "newer", kind: "git", lastOpened: "2026-12-01T00:00:00Z" } as Project,
      { path: "/tmp/gone", name: "gone", kind: "git", archived: true } as Project,
    ];
    sessions.addProject.mockResolvedValue({ path: "/tmp/older", name: "older" });
    renderStart();
    const recent = screen.getByTestId("recent-projects");
    const names = [...recent.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual(["Open newer", "Open older"]);
    fireEvent.click(screen.getByRole("button", { name: "Open older" }));
    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/tmp/older", null));
    expect(sessions.addProject).toHaveBeenCalledWith("/tmp/older");
  });

  it("lists the repositories the agents already work in while there are few projects, and adds one with a click", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => command === "projects_found"
      ? [{ path: "/tmp/found-a", name: "found-a", agents: ["claude", "codex"] }, { path: "/tmp/demo", name: "demo", agents: ["claude"] }]
      : null);
    store.projects = [{ path: "/tmp/demo", name: "demo", kind: "git" } as Project];
    sessions.addProject.mockResolvedValue({ path: "/tmp/found-a", name: "found-a" });
    renderStart();
    const found = await screen.findByTestId("found-projects");
    // A repository that is already a project is not offered again.
    expect(found.textContent).toContain("found-a");
    expect(found.textContent).toContain("Claude Code, Codex");
    expect(found.textContent).not.toContain("demo");
    fireEvent.click(screen.getByRole("button", { name: "Add found-a" }));
    await waitFor(() => expect(sessions.addProject).toHaveBeenCalledWith("/tmp/found-a"));
    expect(sessions.startSessionIn).toHaveBeenCalledWith("/tmp/found-a", null);
  });

  it("shows no project lists with nothing recent or found, and stops asking once there are many projects", async () => {
    renderStart();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("projects_found"));
    expect(screen.queryByTestId("home-projects")).toBeNull();
    cleanup();

    vi.mocked(invoke).mockClear();
    store.projects = Array.from({ length: 6 }, (_, i) => ({ path: `/tmp/p${i}`, name: `p${i}`, kind: "git" }) as Project);
    renderStart();
    expect(screen.getByTestId("recent-projects")).toBeTruthy();
    expect(screen.queryByTestId("found-projects")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("projects_found");
  });

  it("refreshes harnesses on app resume while no agent is installed", async () => {
    store.harnesses = [harness("claude", "Claude Code", false)];
    renderStart();
    await act(async () => {
      resumeHandlers.forEach((fn) => fn());
    });
    await waitFor(() => expect(sessions.refreshHarnesses).toHaveBeenCalledTimes(1));
  });

  it("shows the setup guide on a first run, and the composer with a way back once it is skipped", () => {
    setPrefs({ onboardingStatus: "pending" });
    renderStart();
    expect(screen.getByRole("heading", { level: 1, name: "Set up TerminalX" })).toBeTruthy();
    expect(screen.queryByTestId("home-emblem")).toBeNull();
    fireEvent.click(screen.getByTestId("setup-skip"));
    expect(screen.getByTestId("home-emblem")).toBeTruthy();
    fireEvent.click(screen.getByTestId("start-setup-guide-btn"));
    expect(setupGuideUp()).toBe(true);
  });

  it("leaves the guide out where an organization's cloud is there to work in, and once it was finished", () => {
    setPrefs({ onboardingStatus: "pending" });
    const { unmount } = render(<TooltipProvider><StartScreen onOpenSettings={vi.fn()} hasCloud /></TooltipProvider>);
    expect(screen.queryByTestId("setup-guide")).toBeNull();
    unmount();
    setPrefs({ onboardingStatus: "completed" });
    renderStart();
    expect(screen.queryByTestId("setup-guide")).toBeNull();
    expect(screen.queryByTestId("start-setup-guide-btn")).toBeNull();
  });
});
