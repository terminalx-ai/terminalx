import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabEntry } from "@/types/session";
import type { SwarmSnapshot } from "@/lib/swarmClient";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd>{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span>{keys.join("")}</span>,
}));
vi.mock("@/lib/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/models")>("@/lib/models");
  return {
    ...actual,
    useModels: () => [{ id: "claude-sonnet-4-6", label: "Sonnet", harness: "claude", efforts: [], defaultEffort: null }],
  };
});

import { Composer } from "./Composer";
import {
  clearAllSwarmStickyConfigs,
  clearCachedOrchestratorSettings,
  setSwarmStickyConfig,
} from "@/lib/swarmConfig";
import { dismissErrorKey, getErrorToasts, runErrorAction } from "@/lib/errorToasts";
import {
  consumePendingSwarmOpen,
  getActiveSwarmId,
  registerSwarmSnapshot,
  resetSwarmSessionCache,
  setActiveSwarmId,
  SWARM_LAUNCHED_EVENT,
} from "@/lib/swarmCommand";
import { getSessionStore } from "@/lib/sessions";
import { onPanelTab, resetPanelTabs } from "@/lib/panelTab";
import { resetRunsForTests, useRunViewShown } from "@/lib/orchestration";

const tab: TabEntry = {
  id: "tab-swarm-1",
  title: "Claude",
  harness: "claude",
  model: "claude-sonnet-4-6",
  permissionMode: "default",
  status: "idle",
  created: "2026-12-04T00:00:00Z",
  modified: "2026-12-04T00:00:00Z",
};

function makeSnapshot(swarmId: string, goal: string): SwarmSnapshot {
  return {
    swarmId,
    title: goal,
    goal,
    rootDir: "/repo",
    workers: [
      {
        id: "coordinator",
        name: "coordinator",
        role: "Coordinator",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: goal,
        machineTarget: { kind: "local", hostId: "local", label: "Local" },
        workspaceMode: "inherit",
        lastPostSeq: 0,
      },
    ],
    threads: [{ id: "general", title: goal, status: "active", createdAt: "2026-12-04T00:00:00Z" }],
    messages: [],
    tasks: [],
    lastReadSeq: 0,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
  };
}

function SwarmComposerHarness({
  onSend = vi.fn(),
  allowSwarm = false,
  onSwarmCreated = allowSwarm ? undefined : vi.fn(),
  initialDraft = "",
  busy = false,
  tabOverride,
}: {
  onSend?: () => void;
  allowSwarm?: boolean;
  onSwarmCreated?: (snapshot: SwarmSnapshot) => void;
  initialDraft?: string;
  busy?: boolean;
  tabOverride?: Partial<TabEntry>;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <Composer
      tab={{ ...tab, ...tabOverride }}
      cwd="/repo"
      busy={busy}
      draft={draft}
      onDraftChange={setDraft}
      onSend={onSend}
      onStop={vi.fn()}
      onSetModel={vi.fn()}
      onSetEffort={vi.fn()}
      onSetMode={vi.fn()}
      allowSwarm={allowSwarm}
      onSwarmCreated={onSwarmCreated}
      richEditor={false}
    />
  );
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockResolvedValue(null);
  dismissErrorKey("swarm-workers-active:tab-swarm-1");
  dismissErrorKey("swarm-running-agents:tab-swarm-1");
  clearAllSwarmStickyConfigs();
  clearCachedOrchestratorSettings();
  setActiveSwarmId(null);
  resetSwarmSessionCache();
  getSessionStore().sessions.length = 0;
  consumePendingSwarmOpen();
  resetPanelTabs();
  resetRunsForTests();
});

afterEach(() => {
  cleanup();
  dismissErrorKey("swarm-workers-active:tab-swarm-1");
  dismissErrorKey("swarm-running-agents:tab-swarm-1");
  clearAllSwarmStickyConfigs();
  clearCachedOrchestratorSettings();
  setActiveSwarmId(null);
  resetSwarmSessionCache();
  getSessionStore().sessions.length = 0;
  consumePendingSwarmOpen();
  resetPanelTabs();
  resetRunsForTests();
});

describe("Composer /swarm slash command wiring (PRO-616)", () => {
  it("lists /swarm in the slash command palette and inserts /swarm on selection", async () => {
    mockInvoke.mockResolvedValue([]);
    render(<SwarmComposerHarness />);

    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/sw", selectionStart: 3 } });

    const option = await screen.findByRole("option", { name: /\/swarm/ });
    expect(option).toBeTruthy();

    fireEvent.mouseDown(option);
    await waitFor(() => expect(box.value).toBe("/swarm "));
  });

  it("keeps bare /swarm or invalid --workers in composer with an inline alert", async () => {
    const onSend = vi.fn();
    const onSwarmCreated = vi.fn();
    render(<SwarmComposerHarness onSend={onSend} onSwarmCreated={onSwarmCreated} />);

    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/swarm", selectionStart: 6 } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Type a goal after /swarm");
    expect(box.value).toBe("/swarm");
    expect(onSend).not.toHaveBeenCalled();
    expect(onSwarmCreated).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "/swarm Ship it --workers 99", selectionStart: 25 } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("between 1 and 16");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("creates a host-backed swarm without auto-opening RightPanel on 'swarm', and dispatches the @coordinator prompt via onSend", async () => {
    const snapshot = makeSnapshot("swarm-99", "Ship Phase 3");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return snapshot;
      return [];
    });

    const onSend = vi.fn();
    const onSwarmCreated = vi.fn();
    const launchedEvents: SwarmSnapshot[] = [];
    const openedPanelTabs: string[] = [];
    const listener = (e: Event) => launchedEvents.push((e as CustomEvent<SwarmSnapshot>).detail);
    const stopPanelListener = onPanelTab((panelTab) => openedPanelTabs.push(panelTab));
    window.addEventListener(SWARM_LAUNCHED_EVENT, listener);

    try {
      render(<SwarmComposerHarness onSend={onSend} onSwarmCreated={onSwarmCreated} />);
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, {
        target: {
          value: "/swarm Ship Phase 3 --workers 2 --model worker-x --workspace branch --target ssh:gpu-1",
          selectionStart: 85,
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => expect(onSwarmCreated).toHaveBeenCalledWith(snapshot));
      expect(mockInvoke).toHaveBeenCalledWith(
        "swarm_create",
        expect.objectContaining({
          title: "Ship Phase 3",
          goal: "Ship Phase 3",
          rootDir: "/repo",
          coordinatorModel: "claude-sonnet-4-6",
          tabId: "tab-swarm-1",
        }),
      );
      expect(openedPanelTabs).toEqual([]);
      expect(onSend).toHaveBeenCalledTimes(1);
      const [dispatchedPrompt] = onSend.mock.calls[0] as [string];
      expect(dispatchedPrompt).toContain("@coordinator");
      expect(dispatchedPrompt).toContain("swarm-99");
      expect(dispatchedPrompt).toContain("manage_swarm");
      expect(dispatchedPrompt).toContain("publish_overview");
      expect(dispatchedPrompt).toContain("[Open Swarm](terminalx://swarm/swarm-99)");
      expect(dispatchedPrompt).toContain("Target worker count: 2");
      expect(dispatchedPrompt).toContain("worker-x");
      expect(dispatchedPrompt).toContain("branch");
      expect(dispatchedPrompt).toContain("ssh:gpu-1");
      expect(box.value).toBe("");
      expect(getActiveSwarmId()).toBe("swarm-99");
      expect(launchedEvents).toHaveLength(1);
      expect(launchedEvents[0]?.swarmId).toBe("swarm-99");
    } finally {
      window.removeEventListener(SWARM_LAUNCHED_EVENT, listener);
      stopPanelListener();
    }
  });

  it("offers and launches /swarm with allowSwarm alone (TabView local wiring), without auto-opening the Swarm panel or Orchestration Run view", async () => {
    const snapshot = makeSnapshot("swarm-local-only", "Audit logs");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return snapshot;
      return [];
    });

    const onSend = vi.fn();
    const openedPanelTabs: string[] = [];
    const stopPanelListener = onPanelTab((panelTab) => openedPanelTabs.push(panelTab));

    function RunViewObserver() {
      return <output data-testid="run-view-open">{String(useRunViewShown("session-local-1"))}</output>;
    }

    try {
      render(
        <>
          <SwarmComposerHarness onSend={onSend} allowSwarm onSwarmCreated={undefined} />
          <RunViewObserver />
        </>,
      );

      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "/sw", selectionStart: 3 } });
      expect(await screen.findByRole("option", { name: /\/swarm/ })).toBeTruthy();

      fireEvent.change(box, { target: { value: "/swarm Audit logs", selectionStart: 17 } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(openedPanelTabs).toEqual([]);
      expect(getActiveSwarmId()).toBe("swarm-local-only");
      expect(screen.getByTestId("run-view-open").textContent).toBe("false");
    } finally {
      stopPanelListener();
    }
  });

  it("targets another worktree when --dir is passed to /swarm (S4)", async () => {
    const snapshot = makeSnapshot("swarm-dir-99", "Fix worktree");
    snapshot.rootDir = "/worktrees/feature-b";
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return snapshot;
      return [];
    });

    const onSend = vi.fn();
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, {
      target: { value: "/swarm --dir /worktrees/feature-b Fix worktree", selectionStart: 47 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(mockInvoke).toHaveBeenCalledWith(
      "swarm_create",
      expect.objectContaining({
        rootDir: "/worktrees/feature-b",
        goal: "Fix worktree",
      }),
    );
    const [dispatchedPrompt] = onSend.mock.calls[0] as [string];
    expect(dispatchedPrompt).toContain("Repository root: `/worktrees/feature-b`");
  });

  it("warns and does not launch /swarm immediately while the tab is busy (S9)", async () => {
    const snapshot = makeSnapshot("swarm-busy-1", "Run parallel checks");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return snapshot;
      return [];
    });

    const onSend = vi.fn();
    render(
      <SwarmComposerHarness
        onSend={onSend}
        allowSwarm
        busy
        tabOverride={{ status: "in_progress" }}
      />,
    );
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, {
      target: { value: "/swarm Run parallel checks", selectionStart: 26 },
    });
    fireEvent.keyDown(box, { key: "Enter" });

    // Must not start swarm or interrupt the active turn without confirmation.
    await new Promise((r) => setTimeout(r, 30));
    expect(mockInvoke).not.toHaveBeenCalledWith("swarm_create", expect.anything());
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("/swarm Run parallel checks");
  });

  it("builds the coordinator prompt from snapshot.rootDir returned by swarm_create", async () => {
    const snapshot = makeSnapshot("swarm-canonical-1", "Check canonical root");
    snapshot.rootDir = "/canonical/checkout-a";
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return snapshot;
      return [];
    });

    const onSend = vi.fn();
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, {
      target: { value: "/swarm --dir /requested/checkout-b Check canonical root", selectionStart: 56 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [dispatchedPrompt] = onSend.mock.calls[0] as [string];
    expect(dispatchedPrompt).toContain("Repository root: `/canonical/checkout-a`");
    expect(dispatchedPrompt).not.toContain("Repository root: `/requested/checkout-b`");
  });

  it("never auto-starts a new swarm on plain messages after /swarm, while inheriting sticky preferences on subsequent /swarm commands without leaking Task 1 --dir", async () => {
    const first = makeSnapshot("swarm-t1", "Build auth");
    const second = makeSnapshot("swarm-t2", "Add billing tests");
    let count = 0;
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") {
        count += 1;
        return count === 1 ? first : second;
      }
      return null;
    });

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.change(box, {
      target: {
        value: "/swarm Build auth --workers 3 --workspace branch --model worker-z --dir /worktrees/auth-only",
        selectionStart: 95,
      },
    });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(mockInvoke).toHaveBeenCalledWith(
      "swarm_create",
      expect.objectContaining({ goal: "Build auth", newTask: true }),
    );

    // Plain follow-up messages (even mentioning "swarm") go straight to chat without creating a swarm.
    fireEvent.change(box, { target: { value: "Looks good, use swarm if needed", selectionStart: 31 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe("Looks good, use swarm if needed");
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(1);

    // Explicit subsequent /swarm inherits sticky worker/model/workspace preferences without Task 1's --dir.
    fireEvent.change(box, { target: { value: "/swarm Add billing tests", selectionStart: 24 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
    expect(mockInvoke).toHaveBeenCalledWith(
      "swarm_create",
      expect.objectContaining({
        goal: "Add billing tests",
        rootDir: "/repo",
        newTask: true,
      }),
    );
    const secondPrompt = onSend.mock.calls[2][0] as string;
    expect(secondPrompt).toContain("Target worker count: 3");
    expect(secondPrompt).toContain("Requested worker model: `worker-z`");
    expect(secondPrompt).toContain("Requested worker workspace mode: `branch`");
    expect(secondPrompt).not.toContain("/worktrees/auth-only");
  });

  it("respects --once so a single /swarm task does not enable sticky mode or mutate sticky defaults", async () => {
    const first = makeSnapshot("swarm-once-1", "One-off audit");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return first;
      return null;
    });

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.change(box, {
      target: { value: "/swarm One-off audit --workers 5 --once", selectionStart: 40 },
    });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toContain("Target worker count: 5");

    // Next plain-text prompt must stay normal chat because --once did not turn sticky Swarm on.
    fireEvent.change(box, { target: { value: "Normal follow-up question", selectionStart: 25 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe("Normal follow-up question");
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(1);
  });

  it("retries with force: true when active workers conflict on explicit /swarm and user confirms Stop them and start the new task", async () => {
    const first = makeSnapshot("swarm-active-1", "Task 1");
    const second = makeSnapshot("swarm-active-2", "Task 2");
    let createCount = 0;
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") {
        createCount += 1;
        if (createCount === 1) return first;
        if (createCount === 2) throw new Error("Swarm still has active working members.");
        return second;
      }
      return null;
    });

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "/swarm Task 1", selectionStart: 13 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    fireEvent.change(box, { target: { value: "/swarm Task 2", selectionStart: 13 } });
    fireEvent.keyDown(box, { key: "Enter" });

    let conflictToast: ReturnType<typeof getErrorToasts>[number] | undefined;
    await waitFor(() => {
      conflictToast = getErrorToasts().find((t) => t.key === "swarm-workers-active:tab-swarm-1");
      expect(conflictToast).toBeTruthy();
    });
    const interruptAction = conflictToast!.actions?.find((a) => a.label === "Stop them and start the new task");
    expect(interruptAction).toBeTruthy();
    await runErrorAction(conflictToast!.id, interruptAction!);

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(mockInvoke).toHaveBeenCalledWith(
      "swarm_create",
      expect.objectContaining({ goal: "Task 2", newTask: true, force: true }),
    );
  });

  it("sends plain follow-up replies directly to the active coordinator when swarm background agents are running instead of showing 'Agents are still running'", async () => {
    const first = makeSnapshot("swarm-live-reply", "Review PRs");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return first;
      return null;
    });

    getSessionStore().sessions.push({
      id: "sess-swarm-live",
      title: "Hivemind",
      projectPath: "/repo",
      cwd: "/repo",
      activeTab: tab.id,
      created: "2026-12-04T00:00:00Z",
      modified: "2026-12-04T00:00:00Z",
      tabs: [
        { ...tab, status: "completed" },
        { ...tab, id: "worker-tab-1", title: "@worker-1", swarmWorker: "worker-1", status: "in_progress" },
        { ...tab, id: "worker-tab-2", title: "@worker-2", swarmWorker: "worker-2", status: "in_progress" },
      ],
    } as never);

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    // Sticky swarm is enabled for this session (e.g. from the initial /swarm command).
    act(() => {
      setSwarmStickyConfig("sess-swarm-live", { enabled: true });
    });

    fireEvent.change(box, { target: { value: "Hivemind#3 is merged now", selectionStart: 24 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe("Hivemind#3 is merged now");
    expect(mockInvoke).not.toHaveBeenCalledWith("swarm_create", expect.anything());
    expect(getErrorToasts().find((t) => t.key === "swarm-running-agents:tab-swarm-1")).toBeUndefined();
    expect(box.value).toBe("");
  });

  it("sends plain follow-ups directly to the coordinator when remote swarm workers are active in snapshot cache or backend", async () => {
    const activeSnap = makeSnapshot("swarm-remote-active", "Deploy");
    activeSnap.workers[0].sessionId = "sess-remote-swarm";
    activeSnap.workers[0].tabId = tab.id;
    activeSnap.workers.push({
      id: "w-remote",
      name: "gpu-worker",
      role: "Worker",
      model: "claude-sonnet-4-6",
      state: "working",
      ownedSlice: "tests",
      machineTarget: { kind: "ssh", hostId: "gpu-1", label: "gpu-1" },
      workspaceMode: "inherit",
      lastPostSeq: 0,
    });
    registerSwarmSnapshot(activeSnap);

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    act(() => {
      setSwarmStickyConfig(`tab:${tab.id}`, { enabled: true });
    });

    fireEvent.change(box, { target: { value: "Also run integration tests", selectionStart: 26 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe("Also run integration tests");
    expect(mockInvoke).not.toHaveBeenCalledWith("swarm_create", expect.anything());
    expect(getErrorToasts().find((t) => t.key === "swarm-workers-active:tab-swarm-1")).toBeUndefined();

    // Even with a cold snapshot cache, a backend active-workers conflict on a plain message
    // falls through to a normal coordinator reply instead of showing an error toast.
    resetSwarmSessionCache();
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") throw new Error("Swarm still has active working members.");
      return null;
    });

    fireEvent.change(box, { target: { value: "Skip flaky e2e", selectionStart: 14 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe("Skip flaky e2e");
    expect(getErrorToasts().find((t) => t.key === "swarm-workers-active:tab-swarm-1")).toBeUndefined();
  });

  it("hides SwarmConfigControl in composer while honoring sticky Swarm config changes across explicit /swarm commands (edge case 7)", async () => {
    const t1 = makeSnapshot("swarm-toggle-1", "First swarm");
    const t2 = makeSnapshot("swarm-toggle-2", "Second swarm");
    let count = 0;
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") {
        count += 1;
        return count === 1 ? t1 : t2;
      }
      return null;
    });

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();

    const scopeKey = `tab:${tab.id}`;

    // Configure sticky defaults: workers=4 & workspace=branch (even with legacy enabled: true)
    act(() => {
      setSwarmStickyConfig(scopeKey, { enabled: true, workers: 4, workspaceMode: "branch" });
    });

    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    // Plain text never auto-starts a swarm even when legacy sticky enabled: true is stored
    fireEvent.change(box, { target: { value: "Regular follow-up", selectionStart: 17 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe("Regular follow-up");
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(0);

    // Explicit /swarm picks up workers=4 & workspace=branch
    fireEvent.change(box, { target: { value: "/swarm First swarm", selectionStart: 18 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toContain("Target worker count: 4");
    expect(onSend.mock.calls[1][0]).toContain("Requested worker workspace mode: `branch`");

    // Change workers to 2 before Task 2
    act(() => {
      setSwarmStickyConfig(scopeKey, { workers: 2 });
    });

    fireEvent.change(box, { target: { value: "/swarm Second swarm", selectionStart: 19 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
    expect(onSend.mock.calls[2][0]).toContain("Target worker count: 2");
    expect(onSend.mock.calls[2][0]).toContain("Requested worker workspace mode: `branch`");
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(2);
  });

  it("keeps Swarm toolbar button removed (#1965), toggles /swarm prefix via + menu, and never auto-starts swarms on subsequent plain messages", async () => {
    const t1 = makeSnapshot("swarm-opt-1", "Task 1 via menu");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "swarm_create") return t1;
      return null;
    });

    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SwarmComposerHarness onSend={onSend} allowSwarm />);
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();

    // Open + menu and toggle Swarm mode on -> inserts `/swarm ` prefix into composer
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    const option = await screen.findByTestId("composer-option-swarm");
    expect(option.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(option);

    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(box.value).toBe("/swarm ");

    // Toolbar stays clean per #1965 even when /swarm is active in draft
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();

    // Reopening + shows Swarm mode active for this draft; clicking it again strips `/swarm `
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    const activeOpt = await screen.findByTestId("composer-option-swarm");
    expect(activeOpt.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(activeOpt);
    expect(box.value).toBe("");

    // Toggle Swarm mode on with existing text -> prepends `/swarm ` and launches swarm
    fireEvent.change(box, { target: { value: "Task 1 via menu", selectionStart: 15 } });
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-option-swarm"));
    expect(box.value).toBe("/swarm Task 1 via menu");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toContain("@coordinator");

    // Next plain message stays normal chat without needing to toggle anything off
    fireEvent.change(box, { target: { value: "Plain follow-up", selectionStart: 15 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0]).toBe("Plain follow-up");
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(1);
  });
});
