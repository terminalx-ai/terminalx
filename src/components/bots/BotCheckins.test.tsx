import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotCheckin } from "@/types/botCheckins";
import type { BotChatAppsView } from "@/types/botChatApps";
import type { Bot } from "@/types/bots";
import { TooltipProvider } from "@/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
  checkins: [] as BotCheckin[],
  chatApps: null as BotChatAppsView | null,
  runNow: vi.fn(),
  cancel: vi.fn(),
  setSlackOptions: vi.fn(),
}));

vi.mock("@/lib/botCheckins", async (original) => {
  const actual = await original<typeof import("@/lib/botCheckins")>();
  return {
    ...actual,
    useBotCheckins: () => mocks.checkins.filter((c) => c.state === "pending"),
    useSessionCheckins: (_botId: string | null, sessionId: string | null) =>
      mocks.checkins.filter((c) => c.state === "pending" && (!sessionId || c.sessionId === sessionId)),
    runCheckinNow: (...args: unknown[]) => mocks.runNow(...args),
    cancelBotCheckin: (...args: unknown[]) => mocks.cancel(...args),
  };
});

vi.mock("@/lib/botChatApps", async (original) => {
  const actual = await original<typeof import("@/lib/botChatApps")>();
  return {
    ...actual,
    useChatApps: () => mocks.chatApps,
    useChatAppsError: () => null,
    refreshChatApps: vi.fn(async () => undefined),
    setSlackOptions: (...args: unknown[]) => mocks.setSlackOptions(...args),
  };
});

vi.mock("@/lib/botItems", () => ({
  useBotItems: () => ({ list: { items: [] }, error: null }),
  useNeedsYou: () => null,
  useNeedsYouError: () => null,
  needsYouTrouble: () => null,
  reloadBotItems: vi.fn(),
  giveBotWork: vi.fn(),
  sameDay: () => false,
  snoozed: () => false,
}));

vi.mock("@/lib/automations", () => ({
  useAutomationStore: () => ({ automations: [], runs: {} }),
  loadAutomationRuns: vi.fn(async () => undefined),
}));

vi.mock("@/lib/botDuties", () => ({
  dutiesOf: () => [],
  dutiesApi: { state: vi.fn(async () => null), run: vi.fn(), switch: vi.fn() },
  lastRun: () => null,
  wakesOn: () => "",
  clockOf: () => "",
  runAt: () => "",
  runOutcome: () => "",
  reportsToLabel: () => "You",
}));

vi.mock("@/lib/botHandoffs", () => ({
  useTeamBrief: () => ({ brief: null }),
  useSharedBotHandoffs: () => ({ list: null }),
  botHandoffsApi: { resend: vi.fn() },
  handoffOpen: () => false,
  handoffStateLabel: () => "",
}));

vi.mock("@/lib/botMemory", () => ({
  useBotRoleMemory: () => ({ view: null }),
  hasRoleDraft: () => false,
}));

vi.mock("@/lib/bots", () => ({
  useBotStore: () => ({ bots: [sampleBot], loaded: true, error: null, unreadable: 0 }),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ sessions: [], harnesses: [] }),
  openBot: vi.fn(),
  selectSession: vi.fn(),
}));

vi.mock("@/lib/orchestration", () => ({
  useRunsByLead: () => ({}),
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: { state: "signed-out", identity: null, organizations: [] } }),
}));

vi.mock("@/lib/mcpServers", async (original) => {
  const actual = await original<typeof import("@/lib/mcpServers")>();
  return {
    ...actual,
    mcp: { ...actual.mcp, list: vi.fn(async () => ({ servers: [] })) },
  };
});

vi.mock("@/lib/api", async (original) => {
  const actual = await original<typeof import("@/lib/api")>();
  return {
    ...actual,
    gh: { connectionStatus: vi.fn(async () => ({ state: "disconnected" })) },
    issues: { linearStatus: vi.fn(async () => ({ connected: false })) },
  };
});

import { BotCheckinLine } from "./BotCheckinLine";
import { BotInspectorPanel } from "./BotInspectorPanel";
import { SlackPresenceSwitches } from "./BotChatApps";
import { BotMessageCard } from "./BotMessageCards";

const sampleBot: Bot = {
  id: "b1",
  slug: "kestrel",
  name: "Kestrel",
  roleTitle: "CTO",
  roleTemplateId: "cto",
  harness: "claude",
  model: "",
  access: "full",
  runsOn: "thisMac",
  reportsTo: "owner",
  worksIn: ["personal"],
  created: "2026-12-30T10:00:00Z",
  modified: "2026-12-30T10:00:00Z",
};

const sampleCheckin: BotCheckin = {
  id: "chk_1",
  botId: "b1",
  sessionId: "s1",
  tabId: "t1",
  title: "CI on PR #42",
  prompt: "STATELESS_PROMPT_NEVER_SHOWN_IN_CHAT",
  everySeconds: 180,
  remaining: 2,
  maxTimes: 3,
  nextAt: "2026-12-30T12:03:00Z",
  silentOnChatApps: true,
  createdAt: "2026-12-30T12:00:00Z",
  state: "pending",
};

describe("Bot check-ins and Slack status/reaction UI", () => {
  beforeEach(() => {
    mocks.checkins = [sampleCheckin];
    mocks.chatApps = {
      services: [
        {
          service: "slack",
          connected: true,
          state: "connected",
          why: "",
          account: { name: "Kestrel Studio" },
          links: [],
          code: null,
        },
      ],
      alsoSendsTo: [],
      slackOptions: { showStatusInThread: false, reactOnLifecycle: false },
      activity: [],
    };
    mocks.runNow.mockReset().mockResolvedValue(sampleCheckin);
    mocks.cancel.mockReset().mockResolvedValue({ ...sampleCheckin, state: "cancelled", remaining: 0 });
    mocks.setSlackOptions.mockReset().mockResolvedValue(mocks.chatApps);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a quiet single check-in line without bordered card or verbatim prompt", async () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    const onRun = vi.fn(async () => undefined);
    const onCancel = vi.fn(async () => undefined);

    render(<BotCheckinLine checkin={sampleCheckin} nowMs={now} onRunNow={onRun} onCancel={onCancel} />);

    const line = screen.getByTestId("bot-checkin-line");
    expect(line.textContent).toContain("Checks again in 3 min · up to 2 more times");
    expect(line.textContent).not.toContain("STATELESS_PROMPT_NEVER_SHOWN_IN_CHAT");
    expect(line.textContent?.toLowerCase()).not.toContain("wake");
    expect(line.className).not.toContain("bg-card");
    expect(line.querySelector("pre")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() => expect(onRun).toHaveBeenCalledWith("chk_1"));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith("chk_1"));
  });

  it("renders a quiet check-in transcript line without showing the prompt verbatim", () => {
    render(
      <BotMessageCard
        message={{
          seq: 5,
          text: "STATELESS_PROMPT_NEVER_SHOWN_IN_CHAT",
          bot: {
            kind: "checkin",
            from: "terminalx",
            to: "b1",
            toName: "Kestrel",
            title: "CI on PR #42",
            checkinId: "chk_1",
          },
        }}
      />,
    );
    const row = screen.getByTestId("bot-checkin-message");
    expect(row.textContent).toContain("Checked in");
    expect(row.textContent).toContain("CI on PR #42");
    expect(row.textContent).not.toContain("STATELESS_PROMPT_NEVER_SHOWN_IN_CHAT");
    expect(row.querySelector("pre")).toBeNull();
  });

  it("shows Check-ins section under Work tab in BotInspectorPanel with cancel action", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    try {
      render(
        <TooltipProvider>
          <BotInspectorPanel
            bot={sampleBot}
            bots={[sampleBot]}
            tab="home"
            onTabChange={vi.fn()}
            openSessionId="s1"
            onOpenSession={vi.fn()}
            onNewChat={vi.fn()}
            busy={false}
            onOpenItem={vi.fn()}
            onOpenDrawer={vi.fn()}
          />
        </TooltipProvider>,
      );

      const section = screen.getByTestId("inspector-checkins");
      expect(section.textContent).toContain("Check-ins");
      expect(section.textContent).toContain("CI on PR #42");
      expect(section.textContent).toContain("2 left");
      expect(section.textContent).toContain("in 3 min");
      expect(section.textContent).not.toContain("STATELESS_PROMPT_NEVER_SHOWN_IN_CHAT");

      fireEvent.click(screen.getByTestId("inspector-checkin-cancel"));
      expect(mocks.cancel).toHaveBeenCalledWith("b1", "chk_1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the two plain Slack switches under Apps and saves toggles", async () => {
    render(
      <TooltipProvider>
        <BotInspectorPanel
          bot={sampleBot}
          bots={[sampleBot]}
          tab="connectors"
          onTabChange={vi.fn()}
          openSessionId="s1"
          onOpenSession={vi.fn()}
          onNewChat={vi.fn()}
          busy={false}
          onOpenItem={vi.fn()}
          onOpenDrawer={vi.fn()}
        />
      </TooltipProvider>,
    );

    const statusSwitch = screen.getByRole("switch", { name: "Show what Kestrel is doing in the thread" });
    const reactSwitch = screen.getByRole("switch", { name: "React when it starts and when the change is merged" });
    expect(statusSwitch.getAttribute("aria-checked")).toBe("false");
    expect(reactSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(statusSwitch);
    await waitFor(() =>
      expect(mocks.setSlackOptions).toHaveBeenCalledWith("b1", {
        showStatusInThread: true,
        reactOnLifecycle: false,
      }),
    );

    fireEvent.click(reactSwitch);
    await waitFor(() =>
      expect(mocks.setSlackOptions).toHaveBeenCalledWith("b1", {
        showStatusInThread: false,
        reactOnLifecycle: true,
      }),
    );
  });

  it("renders SlackPresenceSwitches cleanly standalone", () => {
    render(<SlackPresenceSwitches bot={sampleBot} view={mocks.chatApps!} />);
    expect(screen.getByRole("switch", { name: "Show what Kestrel is doing in the thread" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "React when it starts and when the change is merged" })).toBeTruthy();
  });
});
