import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null),
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { getSessions, setActiveTab, upsertSession } from "@/lib/sessions";
import { resetSwarmSessionCache } from "@/lib/swarmCommand";
import { openSwarmWorkerTab } from "@/lib/tabActions";
import { getTabState, resetTabLayouts } from "@/lib/tabLayouts";
import { useWorkspacePaneLayout } from "./WorkspacePanes";
import { WorkspaceTabStrip } from "./WorkspaceTabStrip";

afterEach(() => {
  cleanup();
  resetTabLayouts();
  resetSwarmSessionCache();
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockImplementation(async () => null);
});

function makeTab(id: string, title?: string, swarmWorker?: string): TabEntry {
  return {
    id,
    title,
    ...(swarmWorker ? { swarmWorker } : {}),
    harness: "claude",
    model: "claude-opus-5-5",
    permissionMode: "default",
    status: "idle",
    created: `2026-12-05T10:00:00Z`,
    modified: `2026-12-05T10:00:00Z`,
  };
}

function makeSwarmSession(id: string, workerCount: number, activeTab = "coord", extra: TabEntry[] = []): SessionEntry {
  // As the backend makes a worker's tab: titled `@name` and marked with the worker it is for.
  const workers = Array.from({ length: workerCount }, (_, index) => makeTab(`w-${index + 1}`, `@worker-${index + 1}`, `worker-${index + 1}`));
  return {
    id,
    projectPath: `/repos/${id}`,
    cwd: `/repos/${id}`,
    title: "hi",
    created: "2026-12-05T10:00:00Z",
    modified: "2026-12-05T10:00:00Z",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    activeTab,
    tabs: [makeTab("coord", "Coordinator"), ...extra, ...workers],
  };
}

function LayoutProbe({ session, selectedTabId }: { session: SessionEntry; selectedTabId: string }) {
  const layout = useWorkspacePaneLayout(session, { kind: "agent", id: selectedTabId }, true);
  return (
    <TooltipProvider>
      <div data-testid="show-strip">{String(layout.showStrip)}</div>
      <div data-testid="visible-keys">{layout.keys.join(",")}</div>
      {/* The window draws no strip (3-pane layout); this one shows which tabs the session's row holds. */}
      {layout.keys.length > 1 && (
        <WorkspaceTabStrip
          session={session}
          selected={{ kind: "agent", id: selectedTabId }}
          paneRow={layout.row}
        />
      )}
    </TooltipProvider>
  );
}

const stored = (id: string) => getSessions().sessions.find((s) => s.id === id);

describe("swarm worker tabs stay out of the main session tab strip", () => {
  it("keeps the tab strip collapsed with zero @worker-* tabs rendered when 10 swarm workers exist", () => {
    const session = makeSwarmSession("swarm-sess-1", 10, "coord");
    upsertSession(session);
    render(<LayoutProbe session={session} selectedTabId="coord" />);

    expect(screen.getByTestId("show-strip").textContent).toBe("false");
    expect(screen.getByTestId("visible-keys").textContent).toBe("agent:coord");
    expect(screen.queryByRole("tablist", { name: "Workspace tabs" })).toBeNull();
    expect(screen.queryByText(/@worker-/)).toBeNull();
    // All 11 tabs remain intact in session state for the Swarm panel.
    expect(stored("swarm-sess-1")?.tabs).toHaveLength(11);
  });

  it("shows only the actively focused worker alongside the coordinator when explicitly selected from Swarm panel", () => {
    const session = makeSwarmSession("swarm-sess-2", 10, "w-4");
    upsertSession(session);
    render(<LayoutProbe session={session} selectedTabId="w-4" />);

    expect(screen.getByTestId("show-strip").textContent).toBe("false");
    expect(screen.getByTestId("visible-keys").textContent).toBe("agent:coord,agent:w-4");
    expect(screen.getByRole("tab", { name: "@worker-4" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "@worker-1" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "@worker-10" })).toBeNull();
  });

  it("reads a worker's tab from its swarm metadata: a tab the reader named @review stays in the strip", () => {
    const session = makeSwarmSession("swarm-sess-review", 2, "coord", [makeTab("mine", "@review")]);
    upsertSession(session);
    render(<LayoutProbe session={session} selectedTabId="coord" />);

    expect(screen.getByTestId("visible-keys").textContent).toBe("agent:coord,agent:mine");
    expect(screen.getByRole("tab", { name: "@review" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "@worker-1" })).toBeNull();
  });

  it("keeps a worker opened from the Swarm panel's Members list in the strip after the reader switches back", async () => {
    const session = makeSwarmSession("swarm-sess-open", 6, "coord");
    upsertSession(session);

    expect(openSwarmWorkerTab("swarm-sess-open", "w-3")).toBe(true);
    expect(stored("swarm-sess-open")?.activeTab).toBe("w-3");
    const workspace = Object.entries(getTabState().workspaces).find(([, layout]) => layout.pinned?.includes("agent:w-3"));
    expect(workspace, "the worker's tab is pinned in its workspace's layout").toBeTruthy();

    // The reader goes back to the coordinator: the worker's tab is still there to come back to.
    await setActiveTab("swarm-sess-open", "coord");
    render(<LayoutProbe session={stored("swarm-sess-open")!} selectedTabId="coord" />);
    expect(screen.getByTestId("show-strip").textContent).toBe("false");
    expect((screen.getByTestId("visible-keys").textContent ?? "").split(",").sort()).toEqual(["agent:coord", "agent:w-3"]);
    expect(screen.queryByRole("tab", { name: "@worker-1" })).toBeNull();

    // A tab this window does not have opens nothing.
    expect(openSwarmWorkerTab("swarm-sess-open", "gone")).toBe(false);
  });

  it("never lets a worker take the active tab from the coordinator, through every session_updated that follows", () => {
    upsertSession(makeSwarmSession("swarm-sess-3", 0, "coord"));
    // A runtime from before the backend fix names the new worker active, and keeps naming it in each later update.
    upsertSession(makeSwarmSession("swarm-sess-3", 1, "w-1"));
    expect(stored("swarm-sess-3")?.activeTab).toBe("coord");
    for (let workers = 2; workers <= 10; workers++) {
      upsertSession(makeSwarmSession("swarm-sess-3", workers, "w-1"));
      expect(stored("swarm-sess-3")?.activeTab, `after update ${workers}`).toBe("coord");
    }
    // Updates about something else entirely (a status change, a newer modified time) do not move it either.
    const later = makeSwarmSession("swarm-sess-3", 10, "w-10");
    upsertSession({ ...later, modified: "2026-12-05T11:00:00Z", tabs: later.tabs.map((tab) => (tab.id === "w-2" ? { ...tab, status: "in_progress" } : tab)) });
    upsertSession({ ...later, modified: "2026-12-05T11:01:00Z" });
    const after = stored("swarm-sess-3");
    expect(after?.tabs).toHaveLength(11);
    expect(after?.activeTab).toBe("coord");
  });

  it("filters out legacy pre-0.2.52 worker tabIds listed in swarm members even without tab.swarmWorker metadata", async () => {
    // Legacy persisted tabs have NO `swarmWorker` field; only the swarm's members roster links their tabIds.
    const legacyWorkers = Array.from({ length: 3 }, (_, index) => makeTab(`legacy-w-${index + 1}`, `Worker ${index + 1}`));
    const session: SessionEntry = {
      id: "swarm-sess-legacy",
      projectPath: "/repos/swarm-sess-legacy",
      cwd: "/repos/swarm-sess-legacy",
      title: "/swarm fix issues",
      created: "2026-12-05T10:00:00Z",
      modified: "2026-12-05T10:00:00Z",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      activeTab: "legacy-coord",
      tabs: [makeTab("legacy-coord", "Coordinator"), makeTab("user-notes", "Release notes"), ...legacyWorkers],
    };
    upsertSession(session);

    tauriMocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        return [
          {
            swarmId: "swarm-legacy-1",
            title: "Legacy swarm",
            goal: "Fix issues",
            rootDir: "/repos/swarm-sess-legacy",
            workerCount: 4,
            activeWorkerCount: 0,
            messageCount: 4,
            latestSeq: 4,
            createdAt: "2026-12-05T09:00:00Z",
            updatedAt: "2026-12-05T10:00:00Z",
          },
        ];
      }
      if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-legacy-1") {
        return {
          swarmId: "swarm-legacy-1",
          title: "Legacy swarm",
          goal: "Fix issues",
          rootDir: "/repos/swarm-sess-legacy",
          lastReadSeq: 0,
          createdAt: "2026-12-05T09:00:00Z",
          updatedAt: "2026-12-05T10:00:00Z",
          workers: [
            {
              id: "m-coord",
              name: "coordinator",
              role: "Coordinator",
              model: "claude-opus-4-6",
              state: "done",
              ownedSlice: "Coordinate",
              workspaceMode: "inherit",
              machineTarget: { kind: "local", hostId: "local" },
              sessionId: "swarm-sess-legacy",
              tabId: "legacy-coord",
              lastPostSeq: 1,
            },
            ...legacyWorkers.map((tab, idx) => ({
              id: `m-w-${idx + 1}`,
              name: `worker-${idx + 1}`,
              role: "Worker",
              model: "claude-sonnet-4-6",
              state: "done",
              ownedSlice: `Slice ${idx + 1}`,
              workspaceMode: "share",
              machineTarget: { kind: "local", hostId: "local" },
              sessionId: "swarm-sess-legacy",
              tabId: tab.id,
              lastPostSeq: idx + 2,
            })),
          ],
          threads: [],
          tasks: [],
          messages: [],
        };
      }
      return null;
    });

    render(<LayoutProbe session={session} selectedTabId="legacy-coord" />);

    await waitFor(() => {
      expect(screen.getByTestId("visible-keys").textContent).toBe("agent:legacy-coord,agent:user-notes");
    });
    expect(screen.getByRole("tab", { name: "Coordinator" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Release notes" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /Worker / })).toBeNull();
  });

  it("filters out orphaned legacy @worker-* tabs not listed in current swarm members when a session has a persisted swarm", async () => {
    // Mirrors pre-0.2.52 persisted swarm sessions where @worker-1..3 remain in members.json
    // and historical/pruned @worker-4..10 stay in session.tabs with titlePinned=true and no swarmWorker field.
    const listedWorkers = Array.from({ length: 3 }, (_, i) => ({
      ...makeTab(`listed-w-${i + 1}`, `@worker-${i + 1}`),
      titlePinned: true,
    }));
    const orphanedWorkers = Array.from({ length: 7 }, (_, i) => ({
      ...makeTab(`orphan-w-${i + 4}`, `@worker-${i + 4}`),
      titlePinned: true,
    }));
    const session: SessionEntry = {
      id: "swarm-sess-orphans",
      projectPath: "/repos/swarm-sess-orphans",
      cwd: "/repos/swarm-sess-orphans",
      title: "/swarm fix all issues",
      created: "2026-12-05T10:00:00Z",
      modified: "2026-12-05T10:00:00Z",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      activeTab: "orphan-coord",
      tabs: [makeTab("orphan-coord", "Coordinator"), ...listedWorkers, ...orphanedWorkers],
    };
    upsertSession(session);

    tauriMocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        return [
          {
            swarmId: "swarm-orphans-1",
            title: "Orphaned legacy swarm",
            goal: "Fix all issues",
            rootDir: "/repos/swarm-sess-orphans",
            workerCount: 4,
            activeWorkerCount: 0,
            messageCount: 2,
            latestSeq: 2,
            createdAt: "2026-12-05T09:00:00Z",
            updatedAt: "2026-12-05T10:00:00Z",
          },
        ];
      }
      if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-orphans-1") {
        return {
          swarmId: "swarm-orphans-1",
          title: "Orphaned legacy swarm",
          goal: "Fix all issues",
          rootDir: "/repos/swarm-sess-orphans",
          lastReadSeq: 0,
          createdAt: "2026-12-05T09:00:00Z",
          updatedAt: "2026-12-05T10:00:00Z",
          workers: [
            {
              id: "m-coord",
              name: "coordinator",
              role: "Coordinator",
              model: "claude-opus-4-6",
              state: "done",
              ownedSlice: "Coordinate",
              workspaceMode: "inherit",
              machineTarget: { kind: "local", hostId: "local" },
              sessionId: "swarm-sess-orphans",
              tabId: "orphan-coord",
              lastPostSeq: 1,
            },
            ...listedWorkers.map((tab, idx) => ({
              id: `m-w-${idx + 1}`,
              name: `worker-${idx + 1}`,
              role: "Worker",
              model: "claude-sonnet-4-6",
              state: "done",
              ownedSlice: `Slice ${idx + 1}`,
              workspaceMode: "share",
              machineTarget: { kind: "local", hostId: "local" },
              sessionId: "swarm-sess-orphans",
              tabId: tab.id,
              lastPostSeq: idx + 2,
            })),
          ],
          threads: [],
          tasks: [],
          messages: [],
        };
      }
      return null;
    });

    const view = render(<LayoutProbe session={session} selectedTabId="orphan-coord" />);

    await waitFor(() => {
      expect(screen.getByTestId("visible-keys").textContent).toBe("agent:orphan-coord");
    });
    expect(screen.getByTestId("show-strip").textContent).toBe("false");
    expect(screen.queryByRole("tablist", { name: "Workspace tabs" })).toBeNull();
    expect(screen.queryByText(/@worker-/)).toBeNull();

    // Selecting an orphaned worker tab explicitly still shows it alongside the coordinator.
    view.rerender(<LayoutProbe session={session} selectedTabId="orphan-w-7" />);
    expect(screen.getByTestId("show-strip").textContent).toBe("false");
    expect(screen.getByTestId("visible-keys").textContent).toBe("agent:orphan-coord,agent:orphan-w-7");
    expect(screen.getByRole("tab", { name: "@worker-7" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "@worker-4" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "@worker-10" })).toBeNull();
  });

  it("follows the reader's own move to a worker tab, and the backend's echo of it", async () => {
    upsertSession(makeSwarmSession("swarm-sess-4", 4, "coord"));
    await setActiveTab("swarm-sess-4", "w-2");
    expect(stored("swarm-sess-4")?.activeTab).toBe("w-2");
    upsertSession(makeSwarmSession("swarm-sess-4", 4, "w-2"));
    upsertSession(makeSwarmSession("swarm-sess-4", 5, "w-2"));
    expect(stored("swarm-sess-4")?.activeTab).toBe("w-2");
    // And from a worker back to a tab of the reader's.
    upsertSession(makeSwarmSession("swarm-sess-4", 5, "coord"));
    expect(stored("swarm-sess-4")?.activeTab).toBe("coord");
  });
});
