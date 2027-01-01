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

  it("reads the chats again once a cut-off chat says that it goes on by itself, and once it says that it failed", async () => {
    const botHome = vi.fn(async () => ({ bot: sampleBot, items: { botId: "b1", revision: 1, unreadable: 0, items: [] }, chats: [], duties: [], role: { text: "", cut: false } }));
    const api = { botHome, onBotsChanged: () => () => undefined } as unknown as HostApi;
    function Harness({ sessions }: { sessions: SessionSummary[] }) {
      useBotsSessionsByBot(api, [sampleBot], true, 1, sessions);
      return null;
    }
    const cutOff = makeSummary("s-1", "waiting");
    const said = (more: object): SessionSummary => ({ ...cutOff, tabs: [{ ...cutOff.tabs[0]!, ...more }] });
    for (const [at, summary] of [cutOff, said({ goesOnAt: Date.now() + 60_000 }), said({ turnFailed: true })].entries()) {
      await act(async () => root.render(<Harness sessions={[summary]} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(botHome).toHaveBeenCalledTimes(at + 1);
    }
  });

  it("clears chats on host switch or disable, prunes deleted bots, and ignores project sessions or reordering", async () => {
    const bot2: Bot = { ...sampleBot, id: "b2", slug: "iris", name: "Iris" };
    const botHomeA = vi.fn(async (id: string) => ({
      bot: id === "b1" ? sampleBot : bot2,
      items: { botId: id, revision: 1, unreadable: 0, items: [] },
      chats: [makeChat({ sessionId: `a-${id}`, title: `Host A ${id}` })],
      duties: [],
      role: { text: "", cut: false },
    }));
    const botHomeB = vi.fn(async (id: string) => ({
      bot: sampleBot,
      items: { botId: id, revision: 1, unreadable: 0, items: [] },
      chats: [makeChat({ sessionId: `b-${id}`, title: `Host B ${id}` })],
      duties: [],
      role: { text: "", cut: false },
    }));
    const apiA = { botHome: botHomeA, onBotsChanged: vi.fn(() => () => undefined) } as unknown as HostApi;
    const apiB = { botHome: botHomeB, onBotsChanged: vi.fn(() => () => undefined) } as unknown as HostApi;

    let latest: ReturnType<typeof useBotsSessionsByBot> | null = null;
    function Harness({
      api,
      bots,
      enabled,
      sessions,
    }: {
      api: HostApi;
      bots: Bot[];
      enabled: boolean;
      sessions: SessionSummary[];
    }) {
      latest = useBotsSessionsByBot(api, bots, enabled, 1, sessions);
      return null;
    }

    const quickA: SessionSummary = { ...makeSummary("s-q1", "idle"), kind: "quick" };
    const quickB: SessionSummary = { ...makeSummary("s-q2", "idle"), kind: "quick" };
    const projectChat: SessionSummary = { ...makeSummary("s-proj", "in_progress"), kind: "project" };

    await act(async () => {
      root.render(<Harness api={apiA} bots={[sampleBot, bot2]} enabled sessions={[quickA, quickB, projectChat]} />);
      await Promise.resolve();
    });
    expect(botHomeA).toHaveBeenCalledTimes(2);
    expect(Object.keys(latest!.chatsByBot).sort()).toEqual(["b1", "b2"]);

    // Updating a project session or reordering quick sessions must not refetch botHome.
    await act(async () => {
      root.render(
        <Harness
          api={apiA}
          bots={[sampleBot, bot2]}
          enabled
          sessions={[quickB, { ...projectChat, tabs: [{ id: "t-1", harness: "claude", status: "completed" }] }, quickA]}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(botHomeA).toHaveBeenCalledTimes(2);

    // Deleting b2 prunes its chats.
    await act(async () => {
      root.render(<Harness api={apiA} bots={[sampleBot]} enabled sessions={[quickA, quickB]} />);
      await Promise.resolve();
    });
    expect(Object.keys(latest!.chatsByBot)).toEqual(["b1"]);

    // Switching hosts clears Host A's chats immediately and loads Host B's.
    await act(async () => {
      root.render(<Harness api={apiB} bots={[sampleBot]} enabled sessions={[quickA, quickB]} />);
      await Promise.resolve();
    });
    expect(latest!.chatsByBot["b1"]?.[0]?.sessionId).toBe("b-b1");
    expect(latest!.chatsByBot["b2"]).toBeUndefined();

    // Disabling clears chatsByBot.
    await act(async () => {
      root.render(<Harness api={apiB} bots={[sampleBot]} enabled={false} sessions={[]} />);
    });
    expect(latest!.chatsByBot).toEqual({});
  });

  it("ignores an in-flight botHome resolution after unmount", async () => {
    let resolveHome!: (value: unknown) => void;
    const botHome = vi.fn(() => new Promise((resolve) => { resolveHome = resolve; }));
    const api = { botHome, onBotsChanged: vi.fn(() => () => undefined) } as unknown as HostApi;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    function Harness() {
      useBotsSessionsByBot(api, [sampleBot], true, 1, []);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(botHome).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      resolveHome({
        bot: sampleBot,
        items: { botId: "b1", revision: 1, unreadable: 0, items: [] },
        chats: [makeChat({ sessionId: "late" })],
        duties: [],
        role: { text: "", cut: false },
      });
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    // Re-create root for afterEach unmount.
    root = createRoot(container);
  });
});
