import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/types/bots";
import type { BotChannelsView } from "@/types/botChannels";
import type { BotChatAppsView } from "@/types/botChatApps";

const mockUpdateBot = vi.fn();
const mockGetBotStore = vi.fn();
const mockUseAccount = vi.fn();
const mockUseChatApps = vi.fn();
const mockUseBotChannels = vi.fn();
const mockGhStatus = vi.fn();
const mockLinearStatus = vi.fn();

vi.mock("@/lib/bots", () => ({
  useBotStore: () => ({ bots: [], templates: [], loaded: true, error: null, unreadable: 0 }),
  getBotStore: () => mockGetBotStore(),
  updateBot: (...args: unknown[]) => mockUpdateBot(...args),
  pauseBot: vi.fn(),
  resumeBot: vi.fn(),
  deleteBot: vi.fn(),
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => mockUseAccount(),
  getAccount: () => mockUseAccount(),
}));

vi.mock("@/lib/botChatApps", () => ({
  useChatApps: (...args: unknown[]) => mockUseChatApps(...args),
  chatAppName: (s: string) => (s === "slack" ? "Slack" : "Telegram"),
  connectChatApp: vi.fn(),
  disconnectChatApp: vi.fn(),
  linkChatApp: vi.fn(),
  refreshChatApps: vi.fn(),
  setChatAppAlsoSends: vi.fn(),
  unlinkChatApp: vi.fn(),
}));

vi.mock("@/lib/botChannels", () => ({
  useBotChannels: (...args: unknown[]) => mockUseBotChannels(...args),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    gh: { ...actual.gh, connectionStatus: () => mockGhStatus() },
    issues: { ...actual.issues, linearStatus: () => mockLinearStatus() },
  };
});

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ projects: [], harnesses: [{ id: "claude", name: "Claude Code" }], sessions: [] }),
}));

vi.mock("@/lib/automations", () => ({
  useAutomationStore: () => ({ automations: [], runs: {} }),
}));

vi.mock("@/lib/models", () => ({
  useModels: () => [],
  refreshModels: vi.fn(),
  prettyModelId: (id: string) => id,
  EFFORT_LABEL: {},
}));

vi.mock("@/lib/mcpServers", () => ({
  mcp: { list: vi.fn().mockResolvedValue({ servers: [] }) },
}));

vi.mock("@/components/bots/useBotPlace", () => ({
  usePlaceName: () => "Local Mac",
}));

import { botMemoryApi } from "@/lib/botMemory";
import { BotDetailSettings } from "./BotDetailSettings";

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-atlas",
    slug: "atlas",
    name: "Atlas",
    roleTitle: "Watcher",
    roleTemplateId: "watcher",
    harness: "claude",
    model: "",
    effort: undefined,
    runsOn: "thisMac",
    access: "full",
    worksIn: ["personal"],
    whoCanAsk: [],
    reportsTo: "",
    memoryOff: false,
    paused: undefined,
    created: "2026-12-20T00:00:00Z",
    modified: "2026-12-22T08:00:00Z",
    ...overrides,
  };
}

describe("BotDetailSettings — Organizations & Connectors health/activity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage?.clear();
    mockUpdateBot.mockResolvedValue(undefined);
    mockUseAccount.mockReturnValue({
      status: { state: "signed-in", organizations: [{ id: "org-personal", name: "Personal", isPersonal: true }] },
    });
    mockUseChatApps.mockReturnValue(null);
    mockUseBotChannels.mockReturnValue(null);
    mockGhStatus.mockResolvedValue({ state: "connected" });
    mockLinearStatus.mockResolvedValue({ connected: true, viewer: "Paresh" });
  });

  afterEach(() => {
    cleanup();
    window.localStorage?.clear();
  });

  it("hides the Organizations row when the user belongs to no non-personal organizations", () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);

    expect(screen.queryByTestId("bot-detail-organizations")).toBeNull();
    expect(screen.getByTestId("bot-detail-connectors")).toBeTruthy();
  });

  it("shows Organizations when the user has an org, toggles membership with ifModified, and locks the last active place", async () => {
    const bot = makeBot({ worksIn: ["personal"] });
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    mockUseAccount.mockReturnValue({
      status: {
        state: "signed-in",
        organizations: [
          { id: "org-personal", name: "Personal", isPersonal: true },
          { id: "org-acme", name: "Acme Corp", isPersonal: false },
        ],
      },
    });

    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);

    const orgRow = screen.getByTestId("bot-detail-organizations");
    expect(orgRow.textContent).toContain("Personal");
    fireEvent.click(orgRow);

    expect(screen.getByTestId("bot-subpage-organizations")).toBeTruthy();
    const personalSwitch = screen.getByTestId("bot-works-in-switch-personal") as HTMLButtonElement;
    expect(personalSwitch.disabled).toBe(true);

    const acmeSwitch = screen.getByTestId("bot-works-in-switch-org-acme") as HTMLButtonElement;
    expect(acmeSwitch.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(acmeSwitch);
    });

    expect(mockUpdateBot).toHaveBeenCalledWith("bot-atlas", {
      worksIn: ["personal", "org-acme"],
      ifModified: "2026-12-22T08:00:00Z",
    });
  });

  it("tells organizations with the same name apart", () => {
    const bot = makeBot({ worksIn: ["personal", "org-2"] });
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    mockUseAccount.mockReturnValue({
      status: { state: "signed-in", organizations: [{ id: "org-1", name: "Demo", slug: "demo" }, { id: "org-2", name: "Demo", slug: "demo-2" }] },
    });
    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);
    expect(screen.getByTestId("bot-detail-organizations").textContent).toContain("Demo · demo-2");
    fireEvent.click(screen.getByTestId("bot-detail-organizations"));
    const rows = screen.getAllByTestId("bot-works-in-org");
    expect(rows[0].textContent).toContain("Demo · demo");
    expect(rows[1].textContent).toContain("cloud time billed to Demo · demo-2");
  });

  it("surfaces failing channel health and blocked mentions in Connectors, and allows adding a blocked mentioner", async () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });

    const chatApps: BotChatAppsView = {
      services: [
        {
          service: "slack",
          connected: true,
          state: "failing",
          why: "Slack token expired",
          account: { name: "Acme" },
          links: [],
          code: null,
        },
      ],
      alsoSendsTo: [],
      activity: [],
    };
    const channels: BotChannelsView = {
      handle: "@atlas",
      mentions: [
        {
          id: "m1",
          at: "2026-12-22T09:30:00Z",
          by: "@sam",
          from: "sam",
          state: "notAccepted",
          why: "Not in Who can ask",
          thread: { kind: "github", repo: "terminalx-ai/terminalx", number: 2041, title: "Repair frontend tests", url: "https://github.com/terminalx-ai/terminalx/pull/2041" },
        },
      ],
      posts: [
        {
          bot: "bot-atlas",
          at: "2026-12-22T09:45:00Z",
          kind: "review",
          url: "https://github.com/terminalx-ai/terminalx/pull/2038#review",
          thread: { kind: "github", repo: "terminalx-ai/terminalx", number: 2038, title: "Push CI fix", url: "https://github.com/terminalx-ai/terminalx/pull/2038" },
        },
      ],
    };
    mockUseChatApps.mockReturnValue(chatApps);
    mockUseBotChannels.mockReturnValue(channels);

    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);

    const connectorsRow = screen.getByTestId("bot-detail-connectors");
    expect(connectorsRow.textContent).toContain("2 issues");
    fireEvent.click(connectorsRow);

    await waitFor(() => {
      expect(screen.getByTestId("bot-connector-health-slack").textContent).toContain("Can't reach it");
    });
    expect(screen.getByTestId("bot-connector-activity")).toBeTruthy();
    expect(screen.getByText(/terminalx-ai\/terminalx#2038/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId("bot-connector-allow"));
    });
    expect(mockUpdateBot).toHaveBeenCalledWith("bot-atlas", {
      whoCanAsk: [{ kind: "person", id: "sam", name: "sam", may: "ask", github: "sam" }],
      ifModified: "2026-12-22T08:00:00Z",
    });
  });

  it("says that the middle access level asks before anything but a read", () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    render(<BotDetailSettings bot={bot} part="permissions" onBack={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^Asks before acting outside/ }).textContent).toContain("Asks before anything else: an edit, a push, a message or opening a web page.");
  });

  it("routes non-email Linear blocked mentions to Who can ask instead of one-click Allow and surfaces mutation errors in Connectors", async () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    mockUpdateBot.mockRejectedValueOnce(new Error("Save failed: conflict"));

    const channels: BotChannelsView = {
      handle: "@atlas",
      mentions: [
        {
          id: "m-gh",
          at: "2026-12-22T09:40:00Z",
          by: "@sam",
          from: "sam",
          state: "notAccepted",
          why: "Not in Who can ask",
          thread: { kind: "github", repo: "terminalx-ai/terminalx", number: 2041, title: "Fix CI", url: "https://github.com/terminalx-ai/terminalx/pull/2041" },
        },
        {
          id: "m-lin",
          at: "2026-12-22T09:35:00Z",
          by: "Maya Patel",
          from: "Maya Patel",
          state: "notAccepted",
          why: "Not in Who can ask",
          thread: { kind: "linear", issue: "ENG-42", title: "Audit bot watch", url: "https://linear.app/acme/issue/ENG-42" },
        },
      ],
      posts: [],
    };
    mockUseBotChannels.mockReturnValue(channels);

    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);
    fireEvent.click(screen.getByTestId("bot-detail-connectors"));

    // Only GitHub mention gets one-click Allow; Linear display-name mention gets Who can ask.
    expect(screen.getAllByTestId("bot-connector-allow")).toHaveLength(1);
    const whoCanAskBtn = screen.getByTestId("bot-connector-who-can-ask");
    expect(whoCanAskBtn.textContent).toContain("Who can ask");

    // Failed Allow mutation renders the error banner right inside Connectors.
    await act(async () => {
      fireEvent.click(screen.getByTestId("bot-connector-allow"));
    });
    await waitFor(() => {
      expect(screen.getByText(/Save failed: conflict/)).toBeTruthy();
    });

    // Clicking Who can ask navigates to the Who can ask sub-page.
    fireEvent.click(whoCanAskBtn);
    expect(screen.getByTestId("bot-subpage-whoCanAsk")).toBeTruthy();
  });

  it("does not double-count Slack when present in both catalog prefs and live chat apps, and hides Remove on live chat apps", () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    window.localStorage.setItem(
      `terminalx.botApps.v1.${bot.id}`,
      JSON.stringify({ appIds: ["slack"], custom: [] }),
    );
    const chatApps: BotChatAppsView = {
      services: [
        {
          service: "slack",
          connected: true,
          state: "connected",
          why: "",
          account: { name: "Acme" },
          links: [],
          code: null,
        },
      ],
      alsoSendsTo: [],
      activity: [],
    };
    mockUseChatApps.mockReturnValue(chatApps);

    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);

    const connectorsRow = screen.getByTestId("bot-detail-connectors");
    expect(connectorsRow.textContent).toContain("1 connected");
    fireEvent.click(connectorsRow);

    expect(screen.getAllByTestId("bot-connector-row-slack")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Remove Slack" })).toBeNull();
  });

  it("keeps unknown organization switches locked while signed out", () => {
    const bot = makeBot({ worksIn: ["personal", "org-unknown"] });
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    mockUseAccount.mockReturnValue({ status: { state: "signed-out" } });

    render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);
    fireEvent.click(screen.getByTestId("bot-detail-organizations"));

    const unknownSwitch = screen.getByTestId("bot-works-in-switch-org-unknown") as HTMLButtonElement;
    expect(unknownSwitch.disabled).toBe(true);
  });

  it("lists only real notes in Memory, and forgets the one pressed by its place in the file", async () => {
    const bot = makeBot();
    mockGetBotStore.mockReturnValue({ bots: [bot] });
    const lines = ["# Memory", "", "Notes kept across conversations. Longer notes go in `memory/`.", "- 2026-12-20 Water the plants on Fridays."];
    const view = vi.spyOn(botMemoryApi, "view").mockResolvedValue({ role: { text: "", hash: "h" }, memory: { places: [{ key: "bot", lines }] } } as unknown as Awaited<ReturnType<typeof botMemoryApi.view>>);
    const forget = vi.spyOn(botMemoryApi, "forget").mockResolvedValue(undefined as never);
    try {
      render(<BotDetailSettings bot={bot} onBack={vi.fn()} onOpenChat={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Memory" }));
      await screen.findByText(/Water the plants/);
      expect(screen.queryByText(/Notes kept across conversations/)).toBeNull();
      expect(screen.queryByText("# Memory")).toBeNull();
      const buttons = screen.getAllByRole("button", { name: "Forget note" });
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0]!);
      await waitFor(() => expect(forget).toHaveBeenCalledWith("bot-atlas", "bot", lines[3], 3));
    } finally {
      view.mockRestore();
      forget.mockRestore();
    }
  });
});
