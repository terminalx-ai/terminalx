import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import type { MachineConnectionsState } from "@/lib/machineConnections";
import type { SessionEntry } from "@/types/session";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));

// Sessions on paired machines among the palette's own, from what the sidebar lists. No machine here is connected: these are saved rows.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), openTab: vi.fn(), connections: null as unknown as MachineConnectionsState, listeners: new Set<() => void>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(), openUrl: vi.fn() }));
vi.mock("@/components/layout/AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/lib/machineConnections", async (original) => ({
  ...(await original<object>()),
  getMachineConnections: () => mocks.connections,
  subscribeMachineConnections: (listener: () => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
}));
vi.mock("@/lib/terminal", async (original) => ({ ...(await original<object>()), selectSessionTab: mocks.openTab }));

const { CommandPalette } = await import("./CommandPalette");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const store = await import("@/lib/sessions");
const catalog = await import("@/lib/machineCatalog");
const dashboard = await import("@/lib/machineDashboard");

const STUDIO = pairedMachine({ machineId: "m1", name: "Studio" });
const KEY = "machine:m1:p1:r1";
const local: SessionEntry = { id: "here", projectPath: "/code/web", cwd: "/code/web", branch: "main", worktreeRemoved: false, title: "Local work", created: "2026-11-01T00:00:00Z", modified: "2026-11-10T10:00:00Z", archived: false, pinned: false, tabs: [] };
const remote = (id: string, title: string, status = "waiting", extra: object = {}) => ({
  id, projectId: "p1", projectPath: "/w/api", cwd: "/w/api", title, branch: "chore/build", created: "2026-11-01T00:00:00Z", modified: "2026-11-09T10:00:00Z", archived: false, pinned: false,
  tabs: [{ id: `${id}-tab`, harness: "claude", title: "Speed it up", model: "", permissionMode: "default", status, created: "", modified: "" }], ...extra,
});

async function start(sessions: object[], { paired = true, here = [local] }: { paired?: boolean; here?: SessionEntry[] } = {}) {
  mocks.connections = { ready: true, error: null, machines: paired ? [STUDIO] : [], states: {}, attachErrors: {}, connections: {} };
  if (sessions.length) {
    const project = { projectId: "p1", name: "api", path: "/w/api", kind: "git", defaultBranch: "main", archived: false };
    localStorage.setItem("terminalx.machineCatalog.v1", JSON.stringify({ m1: { projects: [project], sessions, unread: [], syncedAt: 1 } }));
  }
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: "/code/web", name: "web", kind: "git" }], lastSelected: "/code/web" };
    if (command === "list_sessions") return here;
    if (command === "session_row_statuses") return {};
    if (command === "local_sections") return { revision: 1, sections: [] };
    if (["list_workspaces", "list_harnesses", "session_summaries"].includes(command)) return [];
    return null;
  });
  await act(async () => {
    await store.refreshEverything();
    store.selectSession(null);
  });
  render(<TooltipProvider><CommandPalette open onOpenChange={vi.fn()} onOpenSettings={vi.fn()} onCreated={vi.fn()} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
}
const row = (id = "r1") => document.getElementById(`machine-session:machine:m1:p1:${id}`);

beforeEach(() => {
  localStorage.clear();
  mocks.openTab.mockReset();
  catalog.resetMachineCatalogForTests();
  dashboard.resetMachineDashboardForTests();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
});
afterEach(cleanup);

describe("sessions on paired machines", () => {
  it("lists them with the machine's name, counts the one that waits, and opens it as the sidebar does", async () => {
    await start([remote("r1", "Tidy the build")]);
    expect(row()?.textContent).toContain("Tidy the build");
    expect(row()?.textContent).toContain("Studio");
    expect(row()?.closest("[role=group]")?.getAttribute("aria-label") ?? row()?.closest("[role=group]")?.textContent).toMatch(/Needs you/);
    expect(screen.getByRole("button", { name: /^Needs you/ }).textContent).toContain("1");
    fireEvent.click(row()!);
    await waitFor(() => expect(store.getSessionStore().selectedSessionId).toBe(KEY));
  });

  it("opens the tab that was chosen", async () => {
    await start([remote("r1", "Tidy the build")]);
    fireEvent.click(document.getElementById(`machine-session-tab:${KEY}:r1-tab`)!);
    await waitFor(() => expect(mocks.openTab).toHaveBeenCalledWith(KEY, { kind: "agent", id: "r1-tab" }));
    expect(store.getSessionStore().selectedSessionId).toBe(KEY);
  });

  it("does not believe a saved turn is still running while the machine is away", async () => {
    await start([remote("r1", "Tidy the build", "in_progress")]);
    expect(within(row()!).queryByTestId("status-working")).toBeNull();
  });

  it("keeps a saved pull request on the row while the machine is away, as the sidebar does", async () => {
    const pr = { number: 12, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false };
    await start([remote("r1", "Tidy the build", "idle", { rowStatus: { tabs: [{ status: "idle" }], branch: "chore/build", branchStatus: { branch: "chore/build", checked: true, headMatches: true, pr } } })]);
    expect(within(row()!).getByTestId("status-checks-failing")).toBeTruthy();
  });

  it("shows a session once when it is also on this computer", async () => {
    await start([remote("here", "Local work"), remote("r1", "Tidy the build")]);
    expect(row("r1")).toBeTruthy();
    expect(row("here")).toBeNull();
    expect(document.getElementById("session:here")).toBeTruthy();
  });

  it("lists nothing of a machine that is no longer paired", async () => {
    await start([remote("r1", "Tidy the build")], { paired: false });
    expect(row()).toBeNull();
    expect(document.getElementById("session:here")).toBeTruthy();
  });

  it("offers a session on a machine none of the actions of one on this computer", async () => {
    await start([remote("r1", "Tidy the build")]);
    const input = screen.getByLabelText("Command palette search");
    const at = (id: string) => {
      for (let i = 0; i < 12 && document.getElementById(id)?.getAttribute("aria-selected") !== "true"; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(document.getElementById(id)?.getAttribute("aria-selected")).toBe("true");
    };
    const rename = () => {
      fireEvent.keyDown(screen.getByLabelText("Command palette search"), { key: "e", ctrlKey: true });
      return document.querySelector("[data-testid=palette-list] input, [role=listbox] input");
    };
    at(row()!.id);
    expect(rename()).toBeNull();
    fireEvent.keyDown(input, { key: "Backspace", ctrlKey: true });
    expect(row()).toBeTruthy();
    // The same keys do work on the one that is here.
    fireEvent.change(input, { target: { value: "local work" } });
    await waitFor(() => expect(row()).toBeNull());
    at("session:here");
    expect(rename()).toBeTruthy();
  });
});
