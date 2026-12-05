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
  projectStartDialogOpen.mockReturnValue(false);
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
    expect(screen.getByTestId("home-radial-glow")).toBeTruthy();
    expect(screen.getByTestId("home-emblem")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Welcome back. Where should we pick up?" })).toBeTruthy();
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

  it("refreshes harnesses on app resume while no agent is installed", async () => {
    store.harnesses = [harness("claude", "Claude Code", false)];
    renderStart();
    await act(async () => {
      resumeHandlers.forEach((fn) => fn());
    });
    await waitFor(() => expect(sessions.refreshHarnesses).toHaveBeenCalledTimes(1));
  });
});
