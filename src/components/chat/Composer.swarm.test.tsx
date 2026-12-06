import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  consumePendingSwarmOpen,
  getActiveSwarmId,
  setActiveSwarmId,
  SWARM_LAUNCHED_EVENT,
} from "@/lib/swarmCommand";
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
}: {
  onSend?: () => void;
  allowSwarm?: boolean;
  onSwarmCreated?: (snapshot: SwarmSnapshot) => void;
  initialDraft?: string;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <Composer
      tab={tab}
      cwd="/repo"
      busy={false}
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
  setActiveSwarmId(null);
  consumePendingSwarmOpen();
  resetPanelTabs();
  resetRunsForTests();
});

afterEach(() => {
  cleanup();
  setActiveSwarmId(null);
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

  it("creates a host-backed swarm, opens RightPanel on 'swarm', and dispatches the @coordinator prompt via onSend", async () => {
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
      expect(openedPanelTabs).toContain("swarm");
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

  it("offers and launches /swarm with allowSwarm alone (TabView local wiring), opening only the Swarm panel and never the Orchestration Run view", async () => {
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
      expect(openedPanelTabs).toEqual(["swarm"]);
      expect(getActiveSwarmId()).toBe("swarm-local-only");
      expect(screen.getByTestId("run-view-open").textContent).toBe("false");
    } finally {
      stopPanelListener();
    }
  });
});
