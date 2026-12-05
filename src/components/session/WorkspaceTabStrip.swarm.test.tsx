import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { getSessions, setActiveTab, upsertSession } from "@/lib/sessions";
import { openSwarmWorkerTab } from "@/lib/tabActions";
import { getTabState, resetTabLayouts } from "@/lib/tabLayouts";
import { useWorkspacePaneLayout } from "./WorkspacePanes";
import { WorkspaceTabStrip } from "./WorkspaceTabStrip";

afterEach(() => {
  cleanup();
  resetTabLayouts();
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
      {layout.showStrip && (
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

    expect(screen.getByTestId("show-strip").textContent).toBe("true");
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
    expect(screen.getByTestId("show-strip").textContent).toBe("true");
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
