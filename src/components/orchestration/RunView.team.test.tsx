import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

const mockInvoke = vi.hoisted(() => vi.fn());
const mockListen = vi.hoisted(() => vi.fn(async () => () => {}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/models")>("@/lib/models");
  return {
    ...actual,
    useModels: () => [],
  };
});

import { noteRun } from "@/lib/orchestration";
import { notifySwarmLaunched, setActiveSwarmId } from "@/lib/swarmCommand";
import type { SwarmSnapshot } from "@/lib/swarmClient";
import { RunView } from "./RunView";

const session = {
  id: "lead-session",
  title: "Lead session",
  projectPath: "/repo",
  cwd: "/repo",
  branch: "main",
  created: "2026-12-04T00:00:00Z",
  modified: "2026-12-04T00:00:00Z",
  activeTab: "t1",
  tabs: [{ id: "t1", title: "Claude", harness: "claude", model: "claude-sonnet-4-6", permissionMode: "default", status: "idle", created: "2026-12-04T00:00:00Z", modified: "2026-12-04T00:00:00Z" }],
} as SessionEntry;

function makeWaitingRun(): Run {
  return {
    id: "run-phase3",
    lead: { sessionId: "lead-session", tabId: "t1" },
    projectPath: "/repo",
    goal: "Ship Phase 3 orchestration tabs",
    created: "2026-12-04T00:00:00Z",
    modified: "2026-12-04T00:00:00Z",
    state: "awaitingApproval",
    workerMode: "acceptEdits",
    budget: { dollars: 15, points: 25 },
    ready: ["core"],
    waiting: [{ piece: "ui", on: ["core"] }],
    estimate: null,
    unestimated: 2,
    pieces: [
      {
        id: "core",
        title: "Build core engine",
        brief: { goal: "Build engine", why: "Foundation", scope: "src/core", outOfScope: "", known: [], readFirst: [], limits: [] },
        owns: ["src/core/**"],
        dependsOn: [],
        doneChecks: [{ type: "command", run: "pnpm test" }],
        agent: "claude",
        model: "claude-sonnet-4-6",
        readsUntrusted: false,
        attempts: 0,
        state: "queued",
      },
      {
        id: "ui",
        title: "Mount UI tabs",
        brief: { goal: "Mount tabs", why: "Visibility", scope: "src/ui", outOfScope: "", known: [], readFirst: [], limits: [] },
        owns: ["src/ui/**"],
        dependsOn: ["core"],
        doneChecks: [{ type: "command", run: "pnpm test" }],
        agent: "claude",
        model: "claude-sonnet-4-6",
        readsUntrusted: false,
        attempts: 0,
        state: "queued",
      },
    ],
  };
}

function makeSwarmSnapshot(swarmId = "swarm-live-1"): SwarmSnapshot {
  return {
    swarmId,
    title: "Live Phase 3 Swarm",
    goal: "Wire Phase 3 end-to-end",
    rootDir: "/repo",
    workers: [
      {
        id: "coordinator",
        name: "coordinator",
        role: "Coordinator",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: "Wire Phase 3 end-to-end",
        machineTarget: { kind: "local", hostId: "local", label: "Local" },
        workspaceMode: "inherit",
        lastPostSeq: 1,
      },
    ],
    threads: [
      {
        id: "general",
        title: "Live Phase 3 Swarm",
        status: "active",
        createdAt: "2026-12-04T00:00:00Z",
      },
    ],
    messages: [
      {
        seq: 1,
        sender: "coordinator",
        text: "@all Swarm started from /swarm command.",
        createdAt: "2026-12-04T00:00:00Z",
        threadId: "general",
        mentions: ["all"],
      },
    ],
    tasks: [],
    lastReadSeq: 1,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
  };
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockClear();
  setActiveSwarmId(null);
});

afterEach(() => {
  cleanup();
  setActiveSwarmId(null);
});

const answer = (run: Run | null, snapshot?: SwarmSnapshot) => mockInvoke.mockImplementation(async (command: string) => {
  if (command === "orchestration_run_for_session") return run;
  if (command === "swarm_get_snapshot") return snapshot ?? null;
  return null;
});
const picked = () => screen.getAllByRole("radio").filter((option) => option.getAttribute("aria-checked") === "true").map((option) => option.textContent);

describe("a run and the live team of a session", () => {
  it("asks for one approval in one place: a plan has no second Approve in its board or its map", async () => {
    const waiting = makeWaitingRun();
    answer(waiting);
    noteRun(waiting);
    render(<RunView session={session} onShowChat={vi.fn()} />);
    expect(screen.queryByTestId("run-view-switch")).toBeNull();
    for (const view of ["Board", "Map"]) {
      fireEvent.click(screen.getByRole("radio", { name: view }));
      expect(screen.getAllByRole("button", { name: /approve/i }).map((button) => button.textContent)).toEqual(["Approve and start"]);
      expect(screen.getByRole("button", { name: /Build core engine/ })).toBeTruthy();
    }
  });

  it("says where the run stands in one word beside its name, breathing only while agents work", () => {
    const expected = [["running", "Working", true], ["awaitingApproval", "Waiting for your approval", false], ["needsYou", "Paused, needs you", false], ["done", "Done", false], ["failed", "Failed", false], ["stopped", "Stopped", false]] as const;
    for (const [state, word, live] of expected) {
      const run: Run = { ...makeWaitingRun(), id: `run-${state}`, state };
      answer(run);
      noteRun(run);
      const { unmount } = render(<RunView session={session} onShowChat={vi.fn()} />);
      expect(screen.getByTestId("run-state").textContent).toBe(word);
      expect(!!screen.getByTestId("run-state").querySelector(".tx-breathe")).toBe(live);
      unmount();
    }
  });

  it("opens the live team when a swarm starts in this session, and keeps the way to plan a run", async () => {
    const snapshot = makeSwarmSnapshot("swarm-live-42");
    answer(null, snapshot);
    render(<RunView session={session} onShowChat={vi.fn()} />);
    await screen.findByRole("button", { name: "Plan a run" });
    act(() => {
      notifySwarmLaunched(snapshot);
    });
    await waitFor(() => expect(picked()).toEqual(["Team"]));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("swarm_get_snapshot", { swarmId: "swarm-live-42" }));
    expect((await screen.findAllByText(/Swarm started from \/swarm command/)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("radio", { name: "Plan a run" }));
    expect(screen.getByRole("button", { name: "Plan a run" })).toBeTruthy();
  });
});
