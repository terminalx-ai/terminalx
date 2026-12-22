import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerTab, TabRow } from "@/lib/sessionTabs";
import type { SessionEntry, TabEntry } from "@/types/session";

const mockOpenRowTab = vi.fn();
const mockRenamePeer = vi.fn();
const mockMoveTabBy = vi.fn();
const mockMoveTabToNewPane = vi.fn();
const mockCloseRowTabTelling = vi.fn();
const mockOpenTabTelling = vi.fn();
const mockConfirmInApp = vi.fn();
const mockUseTabRow = vi.fn();

vi.mock("@/lib/sessionTabs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessionTabs")>();
  return {
    ...actual,
    useTabRow: (...args: unknown[]) => mockUseTabRow(...args),
    useSessionSwarmTabFilter: () => ({ hasSwarm: false, workerTabIds: new Set(), coordinatorTabIds: new Set() }),
    openRowTab: (...args: unknown[]) => mockOpenRowTab(...args),
  };
});

vi.mock("@/lib/tabActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tabActions")>();
  return {
    ...actual,
    renamePeer: (...args: unknown[]) => mockRenamePeer(...args),
    moveTabBy: (...args: unknown[]) => mockMoveTabBy(...args),
    moveTabToNewPane: (...args: unknown[]) => mockMoveTabToNewPane(...args),
    canMoveTab: () => true,
  };
});

vi.mock("@/components/session/TabMenu", () => ({
  closeRowTabTelling: (...args: unknown[]) => mockCloseRowTabTelling(...args),
  openTabTelling: (...args: unknown[]) => mockOpenTabTelling(...args),
}));

vi.mock("@/lib/confirm", () => ({
  confirmInApp: (...args: unknown[]) => mockConfirmInApp(...args),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ harnesses: [{ id: "claude", name: "Claude Code" }], sessions: [] }),
  forkTab: vi.fn(),
}));

import { ChatTabMenu } from "./ChatTabMenu";

function makeTab(id: string, title: string, status: TabEntry["status"] = "completed"): TabEntry {
  return {
    id,
    title,
    harness: "claude",
    model: "claude-opus-4-6",
    permissionMode: "default",
    status,
    created: "2026-12-22T08:00:00Z",
    modified: "2026-12-22T08:00:00Z",
    hasMessages: true,
    conversation: `conv-${id}`,
  } as TabEntry;
}

function makeRow(tabs: TabEntry[]): { session: SessionEntry; row: TabRow } {
  const session = {
    id: "s1",
    title: "fix-ci-push",
    projectPath: "/repo",
    cwd: "/repo",
    activeTab: tabs[0]?.id ?? "",
    tabs,
    created: "2026-12-22T08:00:00Z",
    modified: "2026-12-22T08:00:00Z",
  } as SessionEntry;
  const peers: PeerTab[] = tabs.map((tab) => ({
    kind: "agent",
    id: tab.id,
    key: `agent:${tab.id}`,
    created: tab.created,
    pinned: false,
    sessionId: session.id,
    tab,
    pane: null,
    paneAgent: null,
  }));
  const row: TabRow = {
    workspace: "/repo",
    session,
    sessions: [session],
    tabs: peers,
    layout: { order: peers.map((p) => p.key), pinned: [], muted: [], titles: {}, panes: [] },
  };
  return { session, row };
}

describe("ChatTabMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRenamePeer.mockResolvedValue(undefined);
    mockCloseRowTabTelling.mockResolvedValue(true);
    mockOpenTabTelling.mockResolvedValue(true);
    mockConfirmInApp.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders nothing when a session has only one chat tab", () => {
    const { session, row } = makeRow([makeTab("t1", "Fix CI push")]);
    mockUseTabRow.mockReturnValue(row);

    const { container } = render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the compact pill with amber dot when another tab needs you, switches tabs, and supports inline rename", async () => {
    const { session, row } = makeRow([
      makeTab("t1", "Fix CI push", "completed"),
      makeTab("t2", "Check flaky webkit", "in_progress"),
      makeTab("t3", "Review #2041", "waiting"),
    ]);
    mockUseTabRow.mockReturnValue(row);

    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);

    const trigger = screen.getByTestId("session-chat-tab-menu-trigger");
    expect(trigger.textContent).toContain("Fix CI push");
    expect(trigger.textContent).toContain("1/3");
    expect(screen.getByTestId("session-chat-tab-menu-dot-waiting")).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();

    // Inline rename tab 2 right inside the popover
    fireEvent.click(screen.getByTestId("chat-tab-rename-t2"));
    const input = screen.getByTestId("chat-tab-rename-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "WebKit layout triage" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(mockRenamePeer).toHaveBeenCalledWith(row, row.tabs[1], "WebKit layout triage");

    // Select tab 3
    fireEvent.click(screen.getByTestId("chat-tab-select-t3"));
    expect(mockOpenRowTab).toHaveBeenCalledWith(row, row.tabs[2]);
  });
});
