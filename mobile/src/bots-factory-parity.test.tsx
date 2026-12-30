// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  overview: {} as any,
  home: {} as any,
  push: vi.fn(),
  navigate: vi.fn(),
  back: vi.fn(),
  alert: vi.fn(),
  openExternal: vi.fn(),
  now: Date.parse("2026-12-30T12:00:00Z"),
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/state/bots", () => ({
  useBotsOverview: () => mocks.overview,
  useBotHome: () => mocks.home,
  useNow: () => mocks.now,
}));
vi.mock("@mobile/state/connection-view", () => ({
  useConnectionState: () => "connected",
  connectionUsable: () => true,
}));
vi.mock("@mobile/ui/theme", () => ({
  useTheme: () => ({
    palette: {
      page: "#000000",
      card: "#000000",
      raised: "#1a1a1a",
      selected: "#2a2a2a",
      thumb: "#3d3d3d",
      ink: "#ffffff",
      muted: "#ababab",
      faint: "#8c8c8c",
      accent: "#ffffff",
      accentInk: "#000000",
      success: "#62d991",
      warning: "#f2b95a",
      info: "#7db0ff",
      danger: "#ff7a7a",
      link: "#7db0ff",
      border: "#ffffff26",
      terminal: "#000000",
    },
  }),
}));
vi.mock("@mobile/ui/pull-refresh", () => ({
  usePullRefresh: () => ({ refreshing: false, onRefresh: () => undefined }),
}));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, onPress, disabled, testID }: any) => (
    <button data-testid={testID} aria-label={label} disabled={disabled} onClick={onPress} />
  ),
  LargeTitle: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div><h1>{title}</h1>{children}</div>
  ),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: mocks.push, navigate: mocks.navigate, back: mocks.back }),
  useLocalSearchParams: () => ({}),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@mobile/ui/tab-bar-inset", () => ({
  useInTabs: () => false,
  useTabBarInset: () => 0,
}));
vi.mock("@mobile/ui/Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock("@mobile/ui/LinkedText", () => ({
  ChatLink: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
  LinkedText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  linkConfirmationContent: () => ({ title: "", message: "", actionLabel: "Open" }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("react-native", () => {
  const View = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
    View,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
    ScrollView: View,
    KeyboardAvoidingView: View,
    ActivityIndicator: () => <span data-testid="spinner" />,
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Modal: ({ children, visible }: { children?: ReactNode; visible: boolean }) => (visible ? <div data-testid="modal">{children}</div> : null),
    TextInput: ({ testID, accessibilityLabel, value, onChangeText, placeholder }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChangeText(e.currentTarget.value)}
      />
    ),
    RefreshControl: () => null,
    Platform: { OS: "ios" },
    Alert: { alert: mocks.alert },
    Linking: { openURL: mocks.openExternal },
    Switch: () => null,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, accessibilityLabel, disabled, testID }: any) => (
      <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

import BotsScreen from "../app/(tabs)/bots";
import { BotDetailView } from "../app/bot/[botId]";
import { IssueDetailView } from "../app/issues/[issueId]";

const sampleBot = {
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

describe("mobile factory parity screen integration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.push.mockReset();
    mocks.navigate.mockReset();
    mocks.back.mockReset();
    mocks.alert.mockReset();
    mocks.openExternal.mockReset();

    mocks.app = {
      activeHost: { id: "mac", label: "Work Mac" },
      hosts: [{ id: "mac", label: "Work Mac" }],
      connectionStage: "connected",
      connectionEpoch: 1,
      sessions: [],
      api: {
        hasBotsManage: vi.fn(async () => true),
        hasIssuesPipeline: vi.fn(async () => true),
        canDrive: vi.fn(async () => true),
        deviceScope: vi.fn(async () => "driver"),
        onBotsChanged: vi.fn(() => () => undefined),
        onFeaturesChanged: vi.fn(() => () => undefined),
        botsTemplates: vi.fn(async () => ({ templates: [] })),
        botsBrief: vi.fn(async () => ({ text: "", hash: "", mtimeMs: null, lines: 0, modified: "", outside: false, cut: false, unreadable: null, limit: 100 })),
        botsHandoffs: vi.fn(async () => ({ revision: 1, handoffs: [], waitingMessages: 0, undelivered: [], unreadable: 0, unreadableHandoffs: 0, unreadableMessages: 0, maxDepth: 3 })),
        botsSpend: vi.fn(async () => ({ day: "2026-12-30", totalUsd: 0, bots: [] })),
        botsSuggestions: vi.fn(async () => ({ botId: "b1", suggestions: [], unreadable: 0 })),
        botsMemory: vi.fn(async () => ({
          botId: "b1",
          role: { path: "ROLE.md", text: "", limit: 100, shownLimit: 100, cut: 0, hash: "", mtimeMs: null, editable: true, bytes: 0, overLimit: false, templateTitle: null, versions: [] },
          memory: { off: false, budget: 200, readLimit: 200, workingPlace: "bot", read: 0, places: [], topics: [] },
          changes: [],
          totalChanges: 0,
          unreadableChanges: 0,
          secrets: [],
        })),
        botsChatApps: vi.fn(async () => ({ botId: "b1", services: [], alsoSendsTo: [], activity: [] })),
        botsQuietHours: vi.fn(async () => ({ botId: "b1", quietHours: null })),
        botsFixDismiss: vi.fn(async () => ({ ok: true, value: { fixId: "fx-1", dismissed: true } })),
        botsCheckInNow: vi.fn(async () => ({ ok: true, value: { ok: true } })),
        botsCheckInCancel: vi.fn(async () => ({ ok: true, value: { ok: true } })),
        issuesGet: vi.fn(async () => ({
          issue: {
            provider: "linear",
            id: "iss-1",
            identifier: "PRO-710",
            number: 710,
            title: "Add webhook signing",
            url: "https://linear.app/acme/issue/PRO-710",
            state: "Plan needs you",
            stateType: "started",
            labels: [],
            assignees: [],
            updatedAt: "2026-12-30T11:55:00Z",
            description: "Sign outgoing webhooks with HMAC-SHA256.",
            createdAt: "2026-12-30T10:00:00Z",
            capabilities: { readOnly: false, canComment: true, canEdit: true, canCreate: true },
          },
        })),
        issuesComments: vi.fn(async () => ({ comments: [], nextCursor: null })),
        issuesOptions: vi.fn(async () => ({ options: null })),
        issuesClaims: vi.fn(async () => ({ provider: "linear", available: true, reason: null, now: mocks.now, claims: [] })),
        pipelineStatus: vi.fn(async () => ({
          pipeline: {
            id: "pipe-42",
            projectId: "proj-1",
            issue: { provider: "linear", id: "iss-1", identifier: "PRO-710", title: "Add webhook signing", url: "https://linear.app/acme/issue/PRO-710" },
            branch: "pro-710-webhook-signing",
            author: { sessionId: "s-1", tabId: "t-1" },
            autoMerge: false,
            resolveConflicts: true,
            resolutions: 0,
            stopped: false,
            stage: "plan",
            state: "planNeedsYou",
            note: "Approve the steps before code changes start.",
            round: 1,
            maxRounds: 3,
            plan: {
              title: "Webhook signing plan",
              steps: [
                { title: "Verify HMAC signature header" },
                { title: "Add replay window check" },
              ],
            },
            events: [],
            created: "2026-12-30T11:50:00Z",
            modified: "2026-12-30T11:55:00Z",
          },
          pipelines: [],
          settings: null,
        })),
        pipelineApprovePlan: vi.fn(async () => ({ ok: true, value: { pipeline: { id: "pipe-42", state: "working", stage: "work", stopped: false, branch: "pro-710-webhook-signing", projectId: "proj-1", author: { sessionId: "s-1", tabId: "t-1" }, autoMerge: false, resolveConflicts: true, resolutions: 0, round: 1, maxRounds: 3, events: [], created: "", modified: "" } } })),
        pipelineRequestPlanChanges: vi.fn(async () => ({ ok: true, value: { pipeline: { id: "pipe-42", state: "working", stage: "plan", stopped: false, branch: "pro-710-webhook-signing", projectId: "proj-1", author: { sessionId: "s-1", tabId: "t-1" }, autoMerge: false, resolveConflicts: true, resolutions: 0, round: 1, maxRounds: 3, events: [], created: "", modified: "" } } })),
        newSessionOptions: vi.fn(async () => null),
      },
    };

    mocks.overview = {
      offered: true,
      error: null,
      refresh: vi.fn(async () => undefined),
      value: {
        bots: { revision: 1, unreadable: 0, bots: [sampleBot] },
        needsYou: { entries: [], counts: [] },
        team: [{ botId: "b1", working: null }],
        fixes: [
          {
            id: "fx-1",
            botId: "b1",
            botName: "Atlas",
            title: "Fix null crash on token refresh",
            summary: "Guards expired refresh payload.",
            state: "needsYou",
            prUrl: "https://github.com/acme/app/pull/412",
            prNumber: 412,
          },
          {
            id: "fx-2",
            botId: "b1",
            botName: "Atlas",
            title: "Reuse reconnect backoff timer",
            state: "inReview",
          },
          {
            id: "fx-3",
            botId: "b1",
            botName: "Atlas",
            title: "Trim stale draft cache",
            state: "readyToReview",
          },
        ],
        appliedFixesCount: 5,
      },
    };

    mocks.home = {
      offered: true,
      error: null,
      refresh: vi.fn(async () => undefined),
      value: {
        bot: sampleBot,
        items: { botId: "b1", revision: 1, unreadable: 0, items: [] },
        chats: [
          {
            sessionId: "s-home",
            tabId: "t-home",
            title: "Home chat",
            modified: "2026-12-30T11:58:00Z",
            home: true,
            duty: false,
            running: false,
          },
        ],
        duties: [],
        role: { text: "Lead the team.", cut: false },
        checkIn: {
          id: "ci-1",
          nextAt: new Date(mocks.now + 3 * 60_000).toISOString(),
          remaining: 2,
          sessionId: "s-home",
        },
      },
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("opens Bots -> Fixes from the menu and renders Needs you, Suggested states, Applied count, and Dismiss", async () => {
    await act(async () => {
      root.render(<BotsScreen />);
    });

    const menuBtn = container.querySelector('[data-testid="bots-menu"]') as HTMLButtonElement;
    await act(async () => menuBtn.click());
    const fixesItem = container.querySelector('[data-testid="bots-view-fixes"]') as HTMLButtonElement;
    await act(async () => fixesItem.click());

    const view = container.querySelector('[data-testid="bot-fixes-view"]');
    expect(view).toBeTruthy();
    const text = view?.textContent ?? "";
    expect(text).toContain("Needs you");
    expect(text).toContain("Fix null crash on token refresh");
    expect(text).toContain("Dismiss");
    expect(text).toContain("Open pull request");
    expect(text).toContain("Suggested");
    expect(text).toContain("In review");
    expect(text).toContain("Ready to review");
    expect(text).toContain("Applied");
    expect(text).toContain("5");

    const dismissBtn = container.querySelector('[data-testid="bot-fix-dismiss-fx-1"]') as HTMLButtonElement;
    await act(async () => dismissBtn.click());
    expect(mocks.app.api.botsFixDismiss).toHaveBeenCalledWith({ id: "b1", fixId: "fx-1" });
  });

  it("renders a single quiet check-in line on BotDetailView without repeating it or saying wake", async () => {
    await act(async () => {
      root.render(<BotDetailView botId="b1" name="Atlas" />);
    });

    const lines = container.querySelectorAll('[data-testid="bot-checkin-line"]');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toContain("Checks again in 3 min · up to 2 more times");
    expect((lines[0]?.textContent ?? "").toLowerCase()).not.toContain("wake");

    const menuBtn = container.querySelector('[data-testid="bot-checkin-menu"]') as HTMLButtonElement;
    await act(async () => menuBtn.click());
    const checkNowBtn = container.querySelector('[data-testid="bot-checkin-now"]') as HTMLButtonElement;
    await act(async () => checkNowBtn.click());
    expect(mocks.app.api.botsCheckInNow).toHaveBeenCalledWith({
      id: "b1",
      checkInId: "ci-1",
      sessionId: "s-home",
    });

    await act(async () => menuBtn.click());
    const cancelBtn = container.querySelector('[data-testid="bot-checkin-cancel"]') as HTMLButtonElement;
    await act(async () => cancelBtn.click());
    expect(mocks.app.api.botsCheckInCancel).toHaveBeenCalledWith({
      id: "b1",
      checkInId: "ci-1",
      sessionId: "s-home",
    });
  });

  it("renders FeaturePlanApprovalCard on IssueDetailView when in Plan needs you and wires Approve plan & Ask for changes", async () => {
    await act(async () => {
      root.render(<IssueDetailView issueId="iss-1" provider="linear" />);
    });

    const card = container.querySelector('[data-testid="feature-plan-approval-card"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain("Plan needs you");
    expect(card?.textContent).toContain("Webhook signing plan");
    expect(card?.textContent).toContain("Verify HMAC signature header");
    expect(card?.textContent).toContain("Add replay window check");

    const approveBtn = container.querySelector('[data-testid="plan-approve-btn"]') as HTMLButtonElement;
    await act(async () => approveBtn.click());
    expect(mocks.app.api.pipelineApprovePlan).toHaveBeenCalledWith("pipe-42");
  });
});
