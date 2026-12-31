import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerTab, TabRow } from "@/lib/sessionTabs";
import type { SessionEntry, TabEntry } from "@/types/session";

const mockOpenRowTab = vi.fn();
const mockRenamePeer = vi.fn();
const mockMoveTab = vi.fn();
const mockMoveTabToNewPane = vi.fn();
const mockConfirmCloseTab = vi.fn();
const mockCloseRowTabTelling = vi.fn();
const mockOpenTabTelling = vi.fn();
const mockForkTab = vi.fn();
const mockShowForkSuccess = vi.fn();
const mockUseTabRow = vi.fn();
const mockGetSessionStore = vi.fn();
const mockWorkspaceRow = vi.fn();

vi.mock("@/lib/sessionTabs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessionTabs")>();
  return {
    ...actual,
    useTabRow: (...args: unknown[]) => mockUseTabRow(...args),
    useSessionSwarmTabFilter: () => ({ hasSwarm: false, workerTabIds: new Set(), coordinatorTabIds: new Set() }),
    openRowTab: (...args: unknown[]) => mockOpenRowTab(...args),
    workspaceRow: (...args: unknown[]) => mockWorkspaceRow(...args),
  };
});

vi.mock("@/lib/tabActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tabActions")>();
  return {
    ...actual,
    renamePeer: (...args: unknown[]) => mockRenamePeer(...args),
    moveTab: (...args: unknown[]) => mockMoveTab(...args),
    moveTabToNewPane: (...args: unknown[]) => mockMoveTabToNewPane(...args),
    confirmCloseTab: (...args: unknown[]) => mockConfirmCloseTab(...args),
  };
});

vi.mock("@/components/session/TabMenu", () => ({
  closeRowTabTelling: (...args: unknown[]) => mockCloseRowTabTelling(...args),
  openTabTelling: (...args: unknown[]) => mockOpenTabTelling(...args),
}));

vi.mock("@/lib/forkNotices", () => ({
  showForkSuccess: (...args: unknown[]) => mockShowForkSuccess(...args),
  showForkError: vi.fn(),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ harnesses: [{ id: "claude", name: "Claude Code" }], sessions: [] }),
  getSessionStore: () => mockGetSessionStore(),
  forkTab: (...args: unknown[]) => mockForkTab(...args),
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
  } as TabEntry;
}

function makeRow(
  tabs: TabEntry[],
  opts?: { extraPeers?: PeerTab[]; panes?: TabRow["layout"]["panes"] },
): { session: SessionEntry; row: TabRow } {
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
  const agentPeers: PeerTab[] = tabs.map((tab) => ({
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
  const peers = opts?.extraPeers
    ? [agentPeers[0]!, ...opts.extraPeers, ...agentPeers.slice(1)]
    : agentPeers;
  const row: TabRow = {
    workspace: "/repo",
    session,
    sessions: [session],
    tabs: peers,
    layout: {
      order: peers.map((p) => p.key),
      pinned: [],
      muted: [],
      titles: {},
      panes: opts?.panes ?? [],
    },
  };
  return { session, row };
}

describe("ChatTabMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRenamePeer.mockResolvedValue(undefined);
    mockCloseRowTabTelling.mockResolvedValue(true);
    mockOpenTabTelling.mockResolvedValue(true);
    mockConfirmCloseTab.mockResolvedValue(true);
    mockForkTab.mockResolvedValue({ tabId: "t-fork", turn: 3, note: "Forked at turn 3" });
    mockGetSessionStore.mockReturnValue({ sessions: [] });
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

  it("shows amber dot when another tab needs you, blue dot when working, and supports inline rename & Escape cancel", async () => {
    const { session, row } = makeRow([
      makeTab("t1", "Fix CI push", "completed"),
      makeTab("t2", "Check flaky webkit", "in_progress"),
      makeTab("t3", "Review #2041", "waiting"),
    ]);
    mockUseTabRow.mockReturnValue(row);

    const { rerender } = render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);

    const trigger = screen.getByTestId("session-chat-tab-menu-trigger");
    expect(trigger.textContent).toContain("Fix CI push");
    expect(trigger.textContent).toContain("1/3");
    expect(screen.getByTestId("session-chat-tab-menu-dot-waiting")).toBeTruthy();

    // When active tab is the waiting one, the other hidden tab is working (blue dot).
    rerender(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t3" }} />);
    expect(screen.queryByTestId("session-chat-tab-menu-dot-waiting")).toBeNull();
    expect(screen.getByTestId("session-chat-tab-menu-dot-working")).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();

    // Escape cancels inline rename without closing the popover.
    fireEvent.click(screen.getByTestId("chat-tab-rename-t2"));
    const cancelInput = screen.getByTestId("chat-tab-rename-input") as HTMLInputElement;
    fireEvent.keyDown(cancelInput, { key: "Escape" });
    expect(screen.queryByTestId("chat-tab-rename-input")).toBeNull();
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();

    // Inline rename tab 2 and commit with Enter.
    fireEvent.click(screen.getByTestId("chat-tab-rename-t2"));
    const input = screen.getByTestId("chat-tab-rename-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "WebKit layout triage" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(mockRenamePeer).toHaveBeenCalledWith(row, row.tabs[1], "WebKit layout triage");

    // Select tab 1.
    fireEvent.click(screen.getByTestId("chat-tab-select-t1"));
    expect(mockOpenRowTab).toHaveBeenCalledWith(row, row.tabs[0]);
  });

  it("moves chat tabs past intervening non-chat tabs, forks tabs without a conversation field, and closes via confirmCloseTab with staleness check", async () => {
    const shellPeer: PeerTab = {
      kind: "shell",
      id: "sh1",
      key: "shell:sh1",
      created: "2026-12-22T08:00:00Z",
      pinned: false,
      sessionId: "s1",
      title: "Terminal",
    } as unknown as PeerTab;

    const { session, row } = makeRow(
      [makeTab("t1", "Chat 1", "completed"), makeTab("t2", "Chat 2", "in_progress")],
      { extraPeers: [shellPeer] },
    );
    mockUseTabRow.mockReturnValue(row);
    mockGetSessionStore.mockReturnValue({ sessions: [session] });
    mockWorkspaceRow.mockReturnValue(row);

    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);
    fireEvent.click(screen.getByTestId("session-chat-tab-menu-trigger"));

    // Open actions menu for Chat 1 (at row index 0, next chat is at row index 2 past shellPeer).
    fireEvent.pointerDown(screen.getByTestId("chat-tab-more-t1"), { button: 0, ctrlKey: false });
    await waitFor(() => {
      expect(screen.getByTestId("chat-tab-action-down-t1")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("chat-tab-action-down-t1"));
    expect(mockMoveTab).toHaveBeenCalledWith(row, row.tabs[0], 2);

    // Fork chat works even though conversation is undefined, passing turn & note to showForkSuccess.
    fireEvent.pointerDown(screen.getByTestId("chat-tab-more-t1"), { button: 0, ctrlKey: false });
    await waitFor(() => {
      expect(screen.getByTestId("chat-tab-action-fork-t1")).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-tab-action-fork-t1"));
    });
    expect(mockForkTab).toHaveBeenCalledWith("s1", "t1");
    expect(mockShowForkSuccess).toHaveBeenCalledWith("tab", 3, "Forked at turn 3");

    // Reopen and close Chat 2: uses confirmCloseTab and closes against latestRow.
    fireEvent.click(screen.getByTestId("session-chat-tab-menu-trigger"));
    fireEvent.pointerDown(screen.getByTestId("chat-tab-more-t2"), { button: 0, ctrlKey: false });
    await waitFor(() => {
      expect(screen.getByTestId("chat-tab-action-close-t2")).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-tab-action-close-t2"));
    });
    expect(mockConfirmCloseTab).toHaveBeenCalledWith(row.tabs[2], "Chat 2");
    expect(mockCloseRowTabTelling).toHaveBeenCalledWith(row, row.tabs[2], { kind: "agent", id: "t1" }, "Chat 2");
  });

  it("ignores outside clicks and Escape while a confirm dialog is open, and hides New/Fork when noNewTab is set", async () => {
    const { session, row } = makeRow([
      makeTab("t1", "Chat 1", "completed"),
      makeTab("t2", "Chat 2", "completed"),
    ]);
    mockUseTabRow.mockReturnValue(row);

    render(
      <>
        <ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} noNewTab />
        <div role="alertdialog" data-testid="fake-confirm-dialog">
          <button type="button" data-testid="fake-confirm-btn">Cancel</button>
        </div>
      </>,
    );

    fireEvent.click(screen.getByTestId("session-chat-tab-menu-trigger"));
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();
    expect(screen.queryByTestId("chat-tab-menu-new")).toBeNull();

    // Clicking inside an alertdialog or pressing Escape while one is open keeps popover open.
    fireEvent.mouseDown(screen.getByTestId("fake-confirm-btn"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();
  });

  it("gives up the chat's name in a narrow header, and keeps its dot, its position and its full name for screen readers", () => {
    const { session, row } = makeRow([
      makeTab("t1", "Investigate why the nightly export job times out"),
      makeTab("t2", "Review", "waiting"),
    ]);
    mockUseTabRow.mockReturnValue(row);
    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);

    expect(screen.getByTestId("session-chat-tab-menu-root").className).not.toMatch(/(?:^|\s)shrink-0(?:\s|$)/);
    const trigger = screen.getByTestId("session-chat-tab-menu-trigger");
    expect(trigger.className).not.toMatch(/(?:^|\s)shrink-0(?:\s|$)/);
    // The name's column may go to nothing; what follows and leads it may not, so the chip's smallest width is theirs.
    expect(screen.getByTestId("session-chat-tab-menu-name").className).toContain("grid-cols-[minmax(0,max-content)]");
    expect(screen.getByTestId("session-chat-tab-menu-position").className).toContain("shrink-0");
    expect(screen.getByTestId("session-chat-tab-menu-position").textContent).toBe("1/2");
    expect(screen.getByTestId("session-chat-tab-menu-dot-waiting").className).toContain("shrink-0");
    expect(trigger.getAttribute("aria-label")).toBe(
      "Chats in this session (1 of 2): Investigate why the nightly export job times out. Another chat needs you",
    );
  });

  it("opens its menu inside the window when the chip sits near the right edge", () => {
    const { session, row } = makeRow([makeTab("t1", "Fix CI push"), makeTab("t2", "Review")]);
    mockUseTabRow.mockReturnValue(row);
    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);
    const root = screen.getByTestId("session-chat-tab-menu-root");
    root.getBoundingClientRect = () => ({ left: 400, right: 470, top: 8, bottom: 32, width: 70, height: 24, x: 400, y: 8, toJSON: () => ({}) });
    const before = window.innerWidth;
    window.innerWidth = 640;
    try {
      fireEvent.click(screen.getByTestId("session-chat-tab-menu-trigger"));
      const menu = screen.getByTestId("session-chat-tab-menu");
      // 328 px wide, 8 px clear of the edge: it starts at 304, which is 96 before the chip.
      expect(menu.style.left).toBe("-96px");
    } finally {
      window.innerWidth = before;
    }
  });

  it("stays open for an Escape that a chat's own menu took, though that menu is gone from the page by then", () => {
    const { session, row } = makeRow([makeTab("t1", "Fix CI push"), makeTab("t2", "Review")]);
    mockUseTabRow.mockReturnValue(row);
    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);
    fireEvent.click(screen.getByTestId("session-chat-tab-menu-trigger"));
    // As in a browser: the menu's listener comes first, marks the key as handled, and the menu leaves the page at once.
    const menuTakesIt = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener("keydown", menuTakesIt, true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", menuTakesIt, true);
    expect(screen.getByTestId("session-chat-tab-menu")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("session-chat-tab-menu")).toBeNull();
  });

  it("shows a blue unread dot on the trigger and on unread rows in the dropdown when another tab is unread", () => {
    const t1 = makeTab("t1", "Chat 1", "idle");
    const t2 = { ...makeTab("t2", "Chat 2", "idle"), markedUnread: true };
    const t3 = makeTab("t3", "Chat 3", "completed");
    const { session, row } = makeRow([t1, t2, t3]);
    mockUseTabRow.mockReturnValue(row);

    render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);

    const trigger = screen.getByTestId("session-chat-tab-menu-trigger");
    expect(screen.queryByTestId("session-chat-tab-menu-dot-waiting")).toBeNull();
    expect(screen.queryByTestId("session-chat-tab-menu-dot-working")).toBeNull();
    const unreadDot = screen.getByTestId("session-chat-tab-menu-dot-unread");
    expect(unreadDot.className).toContain("bg-info");
    expect(trigger.getAttribute("aria-label")).toBe(
      "Chats in this session (1 of 3): Chat 1. Another chat is unread",
    );

    fireEvent.click(trigger);
    expect(screen.queryByTestId("chat-tab-unread-t1")).toBeNull();
    expect(screen.getByTestId("chat-tab-unread-t2").className).toContain("bg-info");
    expect(screen.getByTestId("chat-tab-unread-t3").className).toContain("bg-info");
    expect(screen.getByTestId("chat-tab-row-t2").textContent).toContain("Unread");
    expect(screen.getByTestId("chat-tab-row-t3").textContent).toContain("Unread");
  });

  it("hides the trigger unread dot when another tab needs you or is working, and shows none when all others are idle", () => {
    const { session, row } = makeRow([
      makeTab("t1", "Chat 1", "idle"),
      makeTab("t2", "Chat 2", "idle"),
    ]);
    mockUseTabRow.mockReturnValue(row);

    const { rerender } = render(<ChatTabMenu session={session} selected={{ kind: "agent", id: "t1" }} />);
    expect(screen.queryByTestId("session-chat-tab-menu-dot-unread")).toBeNull();
    expect(screen.getByTestId("session-chat-tab-menu-trigger").getAttribute("aria-label")).toBe(
      "Chats in this session (1 of 2): Chat 1",
    );

    const working = makeRow([
      makeTab("t1", "Chat 1", "idle"),
      makeTab("t2", "Chat 2", "in_progress"),
      makeTab("t3", "Chat 3", "completed"),
    ]);
    mockUseTabRow.mockReturnValue(working.row);
    rerender(<ChatTabMenu session={working.session} selected={{ kind: "agent", id: "t1" }} />);
    expect(screen.getByTestId("session-chat-tab-menu-dot-working")).toBeTruthy();
    expect(screen.queryByTestId("session-chat-tab-menu-dot-unread")).toBeNull();
  });
});
