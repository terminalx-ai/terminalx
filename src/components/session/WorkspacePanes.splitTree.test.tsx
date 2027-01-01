import { useState } from "react";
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
  TabView: ({ tab, focused }: { tab: { id: string; title?: string }; focused?: boolean }) => {
    const [mountedFor] = useState(tab.id);
    return (
      <div
        data-testid={`mock-tab-view-${tab.id}`}
        data-focused={focused ? "true" : "false"}
        data-mounted-for={mountedFor}
      >
        Chat tab: {tab.title ?? tab.id}
      </div>
    );
  },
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

const shortcutHandlers = new Map<string, () => void>();

vi.mock("@/lib/hotkeys", () => ({
  useShortcut: vi.fn((action: string, handler: () => void) => {
    shortcutHandlers.set(action, handler);
  }),
  useShortcutKeys: () => [],
}));

vi.mock("@/lib/browser", () => ({
  openBrowserPage: vi.fn(async () => "page-preview-1"),
  pagesFor: (pages: { id: string; workspacePath?: string }[]) => pages,
  useBrowser: () => ({ loaded: true, pages: [], screencast: {} }),
}));

vi.mock("@/lib/swarmCommand", () => ({
  useActiveSwarmId: () => null,
}));

vi.mock("@/components/browser/BrowserView", () => ({
  BrowserView: ({ page }: { page: { id: string } }) => (
    <div data-testid={`mock-browser-view-${page.id}`}>Preview: {page.id}</div>
  ),
}));

vi.mock("@/components/orchestration/LiveSwarmBoard", () => ({
  LiveSwarmBoard: ({ swarmId }: { swarmId: string | null }) => (
    <div data-testid="mock-live-swarm-board" data-swarm-id={swarmId ?? ""}>
      Swarm: {swarmId ?? "none"}
    </div>
  ),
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
  shortcutHandlers.clear();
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
    // Center tab strip is removed; split pane trigger lives in the session header instead.
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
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

  it("supports Preview and Swarm panes, pane swapping, header double-click zoom, and split shortcuts", async () => {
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

    // Open a Preview split beside Chat, then split a Swarm pane below Preview.
    act(() => {
      openWorkspaceSplitPane(layout.row.workspace, {
        initialKind: "chat",
        direction: "horizontal",
        newKind: "preview",
        newTitle: "Preview",
      });
    });

    const previewPaneEl = document.querySelector('[data-pane-kind="preview"]')!;
    const previewPaneId = previewPaneEl.getAttribute("data-pane-id")!;
    expect(screen.getByTestId(`split-preview-empty-${previewPaneId}`)).toBeTruthy();

    act(() => {
      openWorkspaceSplitPane(layout.row.workspace, {
        initialKind: "chat",
        direction: "vertical",
        newKind: "preview",
        newTitle: "Swarm",
        newPayload: { surface: "swarm", swarmId: "swarm-live-1" },
      });
    });

    const swarmBoard = await screen.findByTestId("mock-live-swarm-board");
    expect(swarmBoard.getAttribute("data-swarm-id")).toBe("swarm-live-1");

    const orderBefore = [...document.querySelectorAll("[data-pane-id]")].map((el) =>
      el.getAttribute("data-pane-id"),
    );
    expect(orderBefore).toHaveLength(3);

    // Swap first pane with next pane via its calm header swap button.
    fireEvent.click(screen.getByTestId(`split-pane-swap-${orderBefore[0]}`));
    const orderAfterSwap = [...document.querySelectorAll("[data-pane-id]")].map((el) =>
      el.getAttribute("data-pane-id"),
    );
    expect(orderAfterSwap[0]).toBe(orderBefore[1]);
    expect(orderAfterSwap[1]).toBe(orderBefore[0]);

    // Double-click pane header to zoom, then restore via the zoomed-pane banner button.
    fireEvent.doubleClick(screen.getByTestId(`split-pane-header-${orderAfterSwap[0]}`));
    expect(screen.getByTestId("split-pane-zoom-banner")).toBeTruthy();
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(1);

    fireEvent.click(screen.getByTestId("split-pane-zoom-restore"));
    expect(screen.queryByTestId("split-pane-zoom-banner")).toBeNull();
    expect(document.querySelectorAll("[data-pane-id]").length).toBe(3);

    // Keyboard shortcut `session.focusOtherPane` cycles focus across tree leaves.
    const focusedBefore = document
      .querySelector('[data-pane-focused="true"]')
      ?.getAttribute("data-pane-id");
    act(() => {
      shortcutHandlers.get("session.focusOtherPane")?.();
    });
    const focusedAfter = document
      .querySelector('[data-pane-focused="true"]')
      ?.getAttribute("data-pane-id");
    expect(focusedAfter).not.toBe(focusedBefore);
  });

  it("supports Cmd+D (2-way) and Shift+Cmd+D (3-way) split shortcuts with inset-sheet framing and More Actions menu", () => {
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

    // Cmd+D opens a 2-way horizontal split with inset-sheet pane framing
    fireEvent.keyDown(window, { key: "d", metaKey: true });
    expect(screen.getByTestId("workspace-panes").getAttribute("data-split-mode")).toBe("tree");
    expect(document.querySelectorAll('[data-pane-sheet="true"]').length).toBe(2);

    // Every split leaf exposes a single-row header with More Actions menu trigger
    const firstLeafId = document.querySelector("[data-pane-id]")!.getAttribute("data-pane-id")!;
    expect(screen.getByTestId(`split-pane-more-${firstLeafId}`)).toBeTruthy();

    // Shift+Cmd+D opens the 3-way workbench layout (Chat | Diff | Terminal)
    fireEvent.keyDown(window, { key: "D", metaKey: true, shiftKey: true });
    expect(document.querySelectorAll('[data-pane-sheet="true"]').length).toBe(3);

    // Editable inputs ignore Cmd+D so typing/editing is never hijacked
    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "d", metaKey: true });
    expect(document.querySelectorAll('[data-pane-sheet="true"]').length).toBe(3);
    document.body.removeChild(input);
  });

  it("remounts TabView cleanly when switching tabs in a split-pane leaf so per-tab errors cannot leak across tabs", () => {
    const { session, layout } = makeSessionAndLayout();
    const secondTab = { ...session.tabs[0], id: "tab-chat-2", title: "Second Chat" };
    const multiSession: SessionEntry = { ...session, tabs: [session.tabs[0], secondTab] };
    const secondKey = "agent:tab-chat-2";
    const firstPeer = layout.row.tabs[0] as Extract<TabRow["tabs"][number], { kind: "agent" }>;
    const multiRow: TabRow = {
      ...layout.row,
      sessions: [multiSession],
      tabs: [
        ...layout.row.tabs,
        {
          ...firstPeer,
          id: secondTab.id,
          key: secondKey,
          tab: secondTab,
        },
      ],
    };
    const multiLayout = {
      ...layout,
      row: multiRow,
      keys: multiRow.tabs.map((t) => t.key),
      panes: [{ id: "left" as const, tabs: multiRow.tabs.map((t) => t.key), active: "agent:tab-chat-1" }],
    };

    const view = render(
      <WorkspacePanes
        session={multiSession}
        selected={{ kind: "agent", id: "tab-chat-1" }}
        strip
        layout={multiLayout}
        selectionRequested={false}
        continuationOpen={false}
      />,
    );

    act(() => {
      openWorkspaceSplitPane(multiLayout.row.workspace, {
        initialKind: "chat",
        direction: "horizontal",
        newKind: "diff",
      });
    });

    expect(screen.getByTestId("mock-tab-view-tab-chat-1").getAttribute("data-mounted-for")).toBe("tab-chat-1");

    view.rerender(
      <WorkspacePanes
        session={multiSession}
        selected={{ kind: "agent", id: "tab-chat-2" }}
        strip
        layout={{ ...multiLayout, selectedKey: secondKey }}
        selectionRequested={false}
        continuationOpen={false}
      />,
    );

    expect(screen.getByTestId("mock-tab-view-tab-chat-2").getAttribute("data-mounted-for")).toBe("tab-chat-2");
  });

  it("says so when a preview or a cloud terminal cannot be opened in a split", async () => {
    const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
    const { openBrowserPage } = await import("@/lib/browser");
    vi.mocked(openBrowserPage).mockRejectedValueOnce(new Error("the page process ended"));
    const { session, layout } = makeSessionAndLayout();
    const props = { session, selected: { kind: "agent" as const, id: "tab-chat-1" }, strip: true, layout, selectionRequested: false, continuationOpen: false };
    const said = () => getErrorToasts().map(({ action, cause }) => [action, cause]);
    const view = render(<WorkspacePanes {...props} />);
    act(() => { openWorkspaceSplitPane(layout.row.workspace, { initialKind: "chat", direction: "horizontal", newKind: "preview" }); });
    await act(async () => { fireEvent.click(screen.getByText("Open preview")); });
    expect(said()).toContainEqual(["Couldn't open the preview", "the page process ended"]);
    view.unmount();
    resetWorkspaceSplitTreesForTest();
    const openTerminal = vi.fn().mockRejectedValue(new Error("the workspace did not wake up"));
    const remote = { cloud: { connected: true, canWakeForTerminal: false, backend: {}, terminals: [], openTerminal } } as unknown as Parameters<typeof WorkspacePanes>[0]["remote"];
    // A row without a shell, or the split would show that one.
    const bare = { ...layout, row: { ...layout.row, tabs: layout.row.tabs.filter((tab) => tab.kind !== "terminal") } };
    render(<WorkspacePanes {...props} layout={bare} remote={remote} />);
    act(() => { openWorkspaceSplitPane(layout.row.workspace, { initialKind: "chat", direction: "horizontal", newKind: "terminal" }); });
    await act(async () => { fireEvent.click(screen.getByText("Open shell terminal")); });
    expect(said()).toContainEqual(["Couldn't open a terminal", "the workspace did not wake up"]);
    for (const toast of getErrorToasts()) dismissError(toast.id);
  });
});
