import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { getSessions, upsertSession } from "@/lib/sessions";
import { useWorkspacePaneLayout } from "./WorkspacePanes";
import { WorkspaceTabStrip } from "./WorkspaceTabStrip";

afterEach(() => {
  cleanup();
});

function makeTab(id: string, title?: string): TabEntry {
  return {
    id,
    title,
    harness: "claude",
    model: "claude-opus-5-5",
    permissionMode: "default",
    status: "idle",
    created: `2026-12-05T10:00:00Z`,
    modified: `2026-12-05T10:00:00Z`,
  };
}

function makeSwarmSession(id: string, workerCount: number, activeTab = "coord"): SessionEntry {
  const workers = Array.from({ length: workerCount }, (_, index) => makeTab(`w-${index + 1}`, `@worker-${index + 1}`));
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
    tabs: [makeTab("coord", "Coordinator"), ...workers],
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
    expect(getSessions().sessions.find((s) => s.id === "swarm-sess-1")?.tabs).toHaveLength(11);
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

  it("never steals focus from the coordinator tab when newly spawned swarm worker tabs arrive via session_updated", () => {
    const initial = makeSwarmSession("swarm-sess-3", 0, "coord");
    upsertSession(initial);
    const withSpawnedWorkers = makeSwarmSession("swarm-sess-3", 10, "w-10");
    upsertSession(withSpawnedWorkers);

    const stored = getSessions().sessions.find((s) => s.id === "swarm-sess-3");
    expect(stored?.tabs).toHaveLength(11);
    expect(stored?.activeTab).toBe("coord");
  });
});
