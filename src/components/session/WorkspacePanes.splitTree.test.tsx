import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspacePanes } from "./WorkspacePanes";
import {
  openWorkspaceSplitPane,
  resetWorkspaceSplitTreesForTest,
} from "@/lib/workspaceSplitTree";
import type { SessionEntry } from "@/types/session";
import type { TabRow } from "@/lib/sessionTabs";

vi.mock("./TabView", () => ({
  TabView: ({ tab, focused }: { tab: { id: string; title?: string }; focused?: boolean }) => (
    <div data-testid={`mock-tab-view-${tab.id}`} data-focused={focused ? "true" : "false"}>
      Chat tab: {tab.title ?? tab.id}
    </div>
  ),
}));

vi.mock("@/components/terminal/TerminalView", () => ({
  TerminalView: ({ id, focused }: { id: string; focused?: boolean }) => (
    <div data-testid={`mock-terminal-view-${id}`} data-focused={focused ? "true" : "false"}>
      Terminal: {id}
    </div>
  ),
}));

vi.mock("@/components/terminal/EnvironmentNotice", () => ({
  EnvironmentNotice: () => null,
}));

vi.mock("@/components/changes/ChangesPanel", () => ({
  ChangesPanel: ({ reviewTabId, cwd }: { reviewTabId?: string | null; cwd?: string }) => (
    <div data-testid="mock-changes-panel" data-review-tab={reviewTabId ?? ""}>
      Diff panel for {cwd}
    </div>
  ),
}));

vi.mock("./WorkspaceTabStrip", () => ({
  stripTabId: (tab: { kind: string; id: string }) => `strip-${tab.kind}-${tab.id}`,
  WorkspaceTabStrip: ({ end }: { end?: React.ReactNode }) => (
    <div data-testid="mock-workspace-tab-strip">{end}</div>
  ),
}));

vi.mock("@/lib/hotkeys", () => ({
  useShortcut: vi.fn(),
  useShortcutKeys: () => [],
}));

vi.mock("@/lib/experimentalSettings", () => ({
  useExperimentalSettings: () => ({}),
}));

vi.mock("@/lib/tabViews", () => ({
  toggleTabView: vi.fn(),
  useTabViews: () => ({ views: {}, switching: {} }),
}));

vi.mock("@/lib/agentEvents", () => ({
  useTabLogEvents: () => ({ events: [], version: 0 }),
}));

vi.mock("@/lib/terminal", () => ({
  openTerminal: vi.fn(async () => ({ id: "sess-split:shell-new", title: "Terminal 2" })),
  useTerminals: () => ({ panes: [], selected: {} }),
}));

afterEach(() => {
  cleanup();
  resetWorkspaceSplitTreesForTest();
});

function makeSessionAndLayout() {
  const tab = {
    id: "tab-chat-1",
    harness: "claude",
    title: "Main Chat",
    status: "idle" as const,
  };
  const session = {
    id: "sess-split",
    title: "Split Test Session",
    cwd: "/repo/split",
    projectPath: "/repo/split",
    activeTab: tab.id,
    tabs: [tab],
  } as unknown as SessionEntry;

  const row = {
    workspace: "ws:/repo/split",
    sessions: [session],
    layout: {},
    tabs: [
      {
        kind: "agent" as const,
        id: tab.id,
        key: `agent:${tab.id}`,
        sessionId: session.id,
        tab,
      },
      {
        kind: "terminal" as const,
        id: "sess-split:1",
        key: "terminal:sess-split:1",
        sessionId: session.id,
        pane: { id: "sess-split:1", sessionId: session.id, cwd: "/repo/split", exited: false },
      },
    ],
  } as unknown as TabRow;

  const layout = {
    row,
    keys: row.tabs.map((t) => t.key),
    selectedKey: `agent:${tab.id}`,
    panes: [
      {
        id: "left" as const,
        tabs: row.tabs.map((t) => t.key),
        active: `agent:${tab.id}`,
      },
    ],
    split: false,
    showStrip: true,
  };

  return { session, layout };
}

describe("WorkspacePanes SplitPaneTree integration", () => {
  it("keeps the default layout untouched until split pane mode is activated", () => {
    const { session, layout } = makeSessionAndLayout();

    render(
      <WorkspacePanes
        session={session}
        selected={{ kind: "agent", id: "tab-chat-1" }}
        strip
        layout={layout}
        selectionRequested={false}
        continuationOpen={false}
      />,
    );

    const host = screen.getByTestId("workspace-panes");
    expect(host.getAttribute("data-split-mode")).toBeNull();
    expect(screen.getByTestId("split-pane-trigger")).toBeTruthy();
    expect(screen.getByTestId("mock-tab-view-tab-chat-1")).toBeTruthy();
  });

  it("supports horizontal/vertical splits, Diff + Terminal + Chat panes, resize, zoom, close with sibling promotion, and exit", async () => {
    const { session, layout } = makeSessionAndLayout();

    render(
      <WorkspacePanes
        session={session}
        selected={{ kind: "agent", id: "tab-chat-1" }}
        strip
        layout={layout}
        selectionRequested={false}
        continuationOpen={false}
      />,
    );

    // 1. Activate multi-pane split horizontally with a Diff pane alongside Chat.
    act(() => {
      openWorkspaceSplitPane(layout.row.workspace, {
        initialKind: "chat",
        direction: "horizontal",
        newKind: "diff",
      });
    });

    expect(screen.getByTestId("workspace-panes").getAttribute("data-split-mode")).toBe("tree");
    expect(screen.getByTestId("mock-tab-view-tab-chat-1")).toBeTruthy();
    const diffPane = await screen.findByTestId("mock-changes-panel");
    expect(diffPane.getAttribute("data-review-tab")).toBe("tab-chat-1");

    // 2. Resize the horizontal split via keyboard arrow on the accessible separator.
    const separator = screen.getByRole("separator", { name: "Resize horizontal split" });
    expect(separator.getAttribute("aria-valuenow")).toBe("50");
    fireEvent.keyDown(separator, { key: "ArrowRight" });
    expect(separator.getAttribute("aria-valuenow")).toBe("55");

    // 3. Split the focused Diff pane vertically -> creates a Terminal pane below it.
    const diffPaneEl = document.querySelector('[data-pane-kind="diff"]')!;
    const diffPaneId = diffPaneEl.getAttribute("data-pane-id")!;
    fireEvent.click(screen.getByTestId(`split-pane-v-${diffPaneId}`));

    expect(document.querySelectorAll("[data-pane-id]").length).toBe(3);
    expect(screen.getByTestId("mock-terminal-view-sess-split:1")).toBeTruthy();

    // 4. Zoom the Terminal pane -> only the zoomed leaf is visible; restore brings all 3 back.
    const termPaneEl = document.querySelector('[data-pane-kind="terminal"]')!;
    const termPaneId = termPaneEl.getAttribute("data-pane-id")!;
    fireEvent.click(screen.getByTestId(`split-pane-zoom-${termPaneId}`));
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(1);
    expect(screen.getByTestId(`split-pane-zoom-${termPaneId}`).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByTestId(`split-pane-zoom-${termPaneId}`));
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(3);

    // 5. Close Terminal pane and Diff pane -> sibling promotion leaves the Chat pane alone.
    fireEvent.click(screen.getByTestId(`split-pane-close-${termPaneId}`));
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(2);

    fireEvent.click(screen.getByTestId(`split-pane-close-${diffPaneId}`));
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(1);
    expect(screen.getByTestId("mock-tab-view-tab-chat-1")).toBeTruthy();

    // 6. Exit split view -> cleanly returns to default WorkspacePanes layout.
    fireEvent.click(screen.getByTestId("split-pane-exit"));
    expect(screen.getByTestId("workspace-panes").getAttribute("data-split-mode")).toBeNull();
  });
});
