// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, BotChat } from "@mobile/data/bots";
import type { HostApi, SessionSummary } from "@mobile/data/host-api";
import { buildBotSessions, useBotsSessionsByBot } from "./bot-sessions";

const sampleBot: Bot = {
  id: "b1",
  slug: "atlas",
  name: "Atlas",
  roleTitle: "CTO",
  roleTemplateId: "cto",
  harness: "claude",
  model: "",
  access: "full",
  runsOn: "thisMac",
  reportsTo: "owner",
  worksIn: ["personal"],
  created: "",
  modified: "",
};

function makeChat(overrides: Partial<BotChat> = {}): BotChat {
  return {
    sessionId: "s-1",
    tabId: "t-1",
    title: "GitHub PR #418",
    modified: "2026-12-30T10:00:00Z",
    home: false,
    duty: false,
    running: false,
    ...overrides,
  };
}

function makeSummary(
  id: string,
  status: SessionSummary["tabs"][number]["status"],
  markedUnread?: boolean,
): SessionSummary {
  return {
    id,
    title: "GitHub PR #418",
    project: "p",
    worktree: "w",
    modified: "2026-12-30T10:00:00Z",
    tabs: [{ id: "t-1", harness: "claude", status, ...(markedUnread !== undefined ? { markedUnread } : {}) }],
  };
}

describe("buildBotSessions unread detection", () => {
  it("marks a bot session unread when its tab status is completed even without markedUnread", () => {
    const rows = buildBotSessions({
      bot: sampleBot,
      chats: [makeChat({ sessionId: "s-done", running: false })],
      needsYouEntries: [],
      needsYouCount: 0,
      teamLine: undefined,
      appSessions: [makeSummary("s-done", "completed")],
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("unread");
    expect(rows[0]!.unread).toBe(true);
  });

  it("marks a bot session unread when markedUnread is true on an idle tab", () => {
    const rows = buildBotSessions({
      bot: sampleBot,
      chats: [makeChat({ sessionId: "s-marked", running: false })],
      needsYouEntries: [],
      needsYouCount: 0,
      teamLine: undefined,
      appSessions: [makeSummary("s-marked", "idle", true)],
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("unread");
    expect(rows[0]!.unread).toBe(true);
  });
});

describe("useBotsSessionsByBot live refresh", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("refreshes botHome when api.onBotsChanged fires, when session statuses change, and on manual refresh", async () => {
    let botsChangedListener: (() => void) | null = null;
    let currentChats: BotChat[] = [makeChat({ sessionId: "s-1", running: true })];
    const botHome = vi.fn(async () => ({
      bot: sampleBot,
      items: { botId: "b1", revision: 1, unreadable: 0, items: [] },
      chats: currentChats,
      duties: [],
      role: { text: "", cut: false },
    }));
    const onBotsChanged = vi.fn((listener: () => void) => {
      botsChangedListener = listener;
      return () => {
        if (botsChangedListener === listener) botsChangedListener = null;
      };
    });
    const api = { botHome, onBotsChanged } as unknown as HostApi;

    let latest: ReturnType<typeof useBotsSessionsByBot> | null = null;
    function Harness({ sessions }: { sessions: SessionSummary[] }) {
      latest = useBotsSessionsByBot(api, [sampleBot], true, 1, sessions);
      return null;
    }

    await act(async () => {
      root.render(<Harness sessions={[makeSummary("s-1", "in_progress")]} />);
      await Promise.resolve();
    });
    expect(botHome).toHaveBeenCalledTimes(1);
    expect(latest!.chatsByBot["b1"]?.[0]?.running).toBe(true);

    // 1. Bots changed event arrives after turn completes -> refreshes botHome and clears running.
    currentChats = [makeChat({ sessionId: "s-1", running: false })];
    await act(async () => {
      botsChangedListener?.();
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(botHome).toHaveBeenCalledTimes(2);
    expect(latest!.chatsByBot["b1"]?.[0]?.running).toBe(false);

    // 2. Re-rendering with an identical session status snapshot does not redundantly refetch.
    await act(async () => {
      root.render(<Harness sessions={[makeSummary("s-1", "in_progress")]} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(botHome).toHaveBeenCalledTimes(2);

    // 3. Session status update (in_progress -> completed) triggers a settled refresh.
    currentChats = [makeChat({ sessionId: "s-1", running: false, title: "Updated PR #418" })];
    await act(async () => {
      root.render(<Harness sessions={[makeSummary("s-1", "completed")]} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(botHome).toHaveBeenCalledTimes(3);
    expect(latest!.chatsByBot["b1"]?.[0]?.title).toBe("Updated PR #418");

    // 4. Manual pull-to-refresh refreshes immediately without waiting for debounce.
    currentChats = [makeChat({ sessionId: "s-1", running: false, title: "Refreshed PR #418" })];
    await act(async () => {
      await latest!.refresh();
    });
    expect(botHome).toHaveBeenCalledTimes(4);
    expect(latest!.chatsByBot["b1"]?.[0]?.title).toBe("Refreshed PR #418");
  });
});
