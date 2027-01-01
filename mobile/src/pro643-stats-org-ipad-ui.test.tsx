// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import appConfig from "../app.json";
import {
  CloudApi,
  ORG_MEMBERS_MANAGE_CAPABILITY,
  ORG_OWNERSHIP_TRANSFER_CAPABILITY,
  PROVIDER_DISCLOSURE_VERSION,
} from "@mobile/cloud/api";
import type {
  ForwardedPortInfo,
  SessionSummary,
  StatsUsageResult,
  StatusQuotasResult,
  StatusResourcesResult,
  VisualSnapshotResult,
} from "@mobile/data/host-api";
import type { UnifiedDashboardItem } from "@mobile/state/unified-dashboard";
import type { StoredHost } from "@mobile/store/hosts";
import { themePalette } from "@mobile/ui/theme";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  theme: { name: "Den" as const, scheme: "dark" as "dark" | "light", palette: {} as any },
  catalog: null as any,
  snapshot: { organizations: [] as any[], saved: false, deletesOrganizations: false } as any,
  params: {} as Record<string, string>,
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  navigate: vi.fn(),
  canGoBack: vi.fn(() => true),
  openBrowser: vi.fn(async (_url: string) => ({ type: "opened" })),
  copyClipboard: vi.fn(async (_text: string) => true),
  getClipboard: vi.fn(async () => ""),
  asyncStorageSet: vi.fn(async (_k: string, _v: string) => undefined),
  asyncStorageGet: vi.fn(async (_k: string) => null),
  windowDims: { width: 390, height: 844, scale: 3, fontScale: 1 },
  pages: ["/cloud/compute", "/agent-logins"],
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: () => mocks.snapshot,
}));
vi.mock("@mobile/ui/theme", async (actual) => {
  const mod = await actual<typeof import("@mobile/ui/theme")>();
  return {
    ...mod,
    useTheme: () => ({
      name: mocks.theme.name,
      palette: mod.themePalette(mocks.theme.name, mocks.theme.scheme),
      setName: vi.fn(),
    }),
  };
});
vi.mock("expo-router", () => ({
  Stack: {
    Screen: ({ options }: any) => (
      <div data-testid="stack-header" data-title={options?.title}>
        {options?.headerRight?.()}
      </div>
    ),
  },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({
    push: mocks.push,
    replace: mocks.replace,
    back: mocks.back,
    navigate: mocks.navigate,
    canGoBack: mocks.canGoBack,
  }),
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  useSitemap: () => ({
    contextKey: "",
    filename: "",
    href: "/",
    isInternal: false,
    isGenerated: false,
    children: mocks.pages.map((href) => ({
      contextKey: `.${href}.tsx`,
      filename: href,
      href,
      isInternal: false,
      isGenerated: false,
      children: [],
    })),
  }),
}));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: mocks.openBrowser }));
vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.copyClipboard,
  getStringAsync: mocks.getClipboard,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    setItem: mocks.asyncStorageSet,
    getItem: mocks.asyncStorageGet,
  },
}));
vi.mock("expo-camera", () => ({
  useCameraPermissions: () => [{ granted: true }, vi.fn()],
  CameraView: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("@mobile/ui/PairingScanner", () => ({ PairingScanner: () => <div /> }));
vi.mock("@mobile/ui/Spinner", async (actual) => ({ ...await actual<typeof import("@mobile/ui/Spinner")>(), Spinner: () => <span data-testid="spinner" /> }));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, onPress, testID }: any) => (
    <button type="button" data-testid={testID} aria-label={label} onClick={onPress} />
  ),
  LargeTitle: ({ title, children }: any) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  ),
}));
vi.mock("@mobile/ui/primitives", async (actual) => {
  const mod = await actual<typeof import("@mobile/ui/primitives")>();
  return {
    ...mod,
    Screen: ({ children, testID, titleActions }: any) => (
      <div data-testid={testID}>
        {titleActions}
        {children}
      </div>
    ),
  };
});
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  return {
    ...native,
    useWindowDimensions: () => mocks.windowDims,
    RefreshControl: () => null,
    Linking: { openURL: vi.fn(async () => undefined) },
    Image: ({ source, testID, accessibilityLabel }: any) => (
      <img
        data-testid={testID}
        aria-label={accessibilityLabel}
        src={typeof source === "object" ? source?.uri : undefined}
      />
    ),
    ActivityIndicator: () => <span data-testid="spinner" />,
  };
});

import StatsScreen from "../app/stats";
import MachinesScreen from "../app/(tabs)/index";
import OrganizationScreen from "../app/organization/[orgId]";
import ComputeProviderScreen from "../app/cloud/provider";
import ShareTargetScreen from "../app/share";
import { redirectSystemPath } from "../app/+native-intent";
import {
  HostResourcesSheet,
  sanitizeProcessDisplayLabel,
} from "@mobile/components/stats-previews/HostResourcesSheet";
import { PreviewsSnapshotsSheet } from "@mobile/components/stats-previews/PreviewsSnapshotsSheet";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import {
  WIDGET_SNAPSHOT_STORAGE_KEY,
  WidgetPreviewCard,
} from "@mobile/components/stats-previews/WidgetPreviewCard";

const HOST_MAC: StoredHost = {
  id: "host-mac-1",
  label: "MacBook Pro",
  hostName: "MacBook Pro",
  publicKeyB64: "pk-mac",
  endpoint: "ws://10.0.0.10:6768",
  lastConnectedAt: 500,
  platform: "macos",
  headless: false,
  provenance: { kind: "explicit" },
};

const SAMPLE_USAGE: StatsUsageResult = {
  totalTokens: 48_600_000,
  estimatedCostUsd: 142.8,
  hasPartialCost: false,
  activeDays: 19,
  cacheShare: 0.76,
  newInputTokens: 8_000_000,
  outputTokens: 3_600_000,
  cacheTokens: 37_000_000,
  reasoningTokens: 0,
  rangeStart: "2026-09-01",
  rangeEnd: "2026-12-10",
  updatedAt: Date.UTC(2026, 11, 10, 12, 0),
  daily: [
    { day: "2026-12-08", totalTokens: 1_200_000, claudeTokens: 800_000, codexTokens: 400_000 },
    { day: "2026-12-09", totalTokens: 2_500_000, claudeTokens: 1_700_000, codexTokens: 800_000 },
    { day: "2026-12-10", totalTokens: 4_100_000, claudeTokens: 3_100_000, codexTokens: 1_000_000 },
  ],
  providers: [
    {
      id: "claude",
      label: "Anthropic",
      enabled: true,
      hasData: true,
      lastModel: "Claude Opus 4.6",
      lastProject: "raccoon",
      totalTokens: 37_200_000,
      sessions: 46,
      activityCount: 190,
      activityLabel: "turns",
      estimatedCostUsd: 120.6,
      hasPartialCost: false,
      unpricedModels: [],
    },
    {
      id: "codex",
      label: "OpenAI",
      enabled: true,
      hasData: true,
      lastModel: "GPT-5.3 Codex",
      lastProject: "raccoon",
      totalTokens: 11_400_000,
      sessions: 18,
      activityCount: 62,
      activityLabel: "turns",
      estimatedCostUsd: 22.2,
      hasPartialCost: false,
      unpricedModels: [],
    },
  ],
};

const SAMPLE_QUOTAS: StatusQuotasResult = {
  revision: 3,
  windows: [
    {
      agent: "claude",
      key: "5h",
      label: "5-hour session window",
      usedPercent: 68,
      resetsAt: Date.now() + 3_600_000,
      windowMinutes: 300,
      updatedAt: Date.now(),
      stale: false,
      source: "oauth",
    },
  ],
  accounts: [
    {
      agent: "claude",
      accountId: "acct-claude-1",
      label: "Claude · Max Plan",
      windows: [
        {
          agent: "claude",
          key: "5h",
          label: "5-hour session window",
          usedPercent: 68,
          resetsAt: Date.now() + 3_600_000,
          windowMinutes: 300,
          updatedAt: Date.now(),
          stale: false,
          source: "oauth",
        },
      ],
      error: null,
      unavailable: false,
    },
    {
      agent: "codex",
      accountId: "acct-codex-1",
      label: "Codex · Team Pro",
      windows: [
        {
          agent: "codex",
          key: "burst",
          label: "5-hour burst quota",
          usedPercent: 88,
          resetsAt: Date.now() + 1_800_000,
          windowMinutes: 300,
          updatedAt: Date.now(),
          stale: false,
          source: "oauth",
        },
      ],
      error: null,
      unavailable: false,
    },
  ],
  codex: { resetCredits: { availableCount: 2 } },
  claude: { lastSuccessAt: Date.now(), retryAt: null, error: null },
  codexRefresh: { lastSuccessAt: Date.now(), retryAt: null, error: null },
};

const SAMPLE_RESOURCES: StatusResourcesResult = {
  sampledAt: Date.now(),
  totalCpuPercent: 66.8,
  totalMemoryMb: 4210,
  host: { totalMemoryMb: 36_864, availableMemoryMb: 14_000, cores: 16 },
  app: {
    mainCpuPercent: 3.2,
    mainMemoryMb: 310,
    webviewCpuPercent: 8.5,
    webviewMemoryMb: 540,
    webviewProcessCount: 2,
  },
  processes: [
    {
      processId: "proc-agent-1",
      kind: "agent",
      label: "/Users/dev/bin/claude-code PID 48102",
      sessionId: "s-1",
      sessionTitle: "feat/mobile-stats",
      tabId: "t-1",
      projectId: "p-1",
      projectName: "raccoon",
      harness: "Claude Code",
      orphaned: false,
      cpuPercent: 18.4,
      memoryMb: 1450,
      childCount: 2,
      killRule: "stop",
    },
    {
      processId: "proc-orphan-2",
      kind: "stray",
      label: "vite-dev",
      sessionId: null,
      sessionTitle: null,
      tabId: null,
      projectId: null,
      projectName: null,
      harness: null,
      orphaned: true,
      cpuPercent: 41.8,
      memoryMb: 2180,
      childCount: 3,
      killRule: "confirm",
    },
  ],
};

const SAMPLE_PORTS: ForwardedPortInfo[] = [
  {
    id: "port-cloud-3000",
    port: 3000,
    localPort: 3000,
    protocol: "http",
    url: "https://pr-418.preview.terminalx.dev",
    label: "Next.js Web Preview",
    source: "preview_url",
    sessionId: "s-1",
    state: "active",
    processName: "node",
  },
  {
    id: "port-tcp-5432",
    port: 5432,
    localPort: 5432,
    protocol: "tcp",
    url: "tcp://127.0.0.1:5432",
    label: "PostgreSQL",
    source: "listening",
    sessionId: "s-1",
    state: "listening",
    processName: "/usr/local/bin/postgres",
  },
];

const SAMPLE_SNAPSHOT: VisualSnapshotResult = {
  available: true,
  source: "browser",
  targetId: "browser-tab-1",
  label: "localhost:5173/checkout",
  mimeType: "image/jpeg",
  width: 1280,
  height: 800,
  sizeBytes: 184 * 1024,
  capturedAt: "14s ago",
  truncated: false,
  inlineLimitBytes: 1024 * 1024,
  dataBase64: "AQIDBA==",
  availableTargets: [
    { source: "browser", targetId: "browser-tab-1", label: "built-in browser", hasFrame: true },
    { source: "simulator", targetId: "sim-iphone-16", label: "iPhone 16 Pro", hasFrame: true },
  ],
  reason: null,
};

const SAMPLE_SESSIONS: SessionSummary[] = [
  {
    id: "s-stats",
    title: "feat/mobile-stats",
    project: "raccoon",
    worktree: "wt-stats",
    branch: "feat/mobile-stats",
    modified: "2026-12-10T10:00:00Z",
    tabs: [{ id: "tab-claude-1", harness: "Claude Code", status: "idle" }],
  },
];

let root: Root;
let container: HTMLDivElement;

const render = (node: ReactNode) => act(async () => { root.render(node); });
const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = async (el: Element | null) => {
  expect(el).not.toBeNull();
  await act(async () => { (el as HTMLElement).click(); });
};
const typeInto = async (el: Element | null, value: string) => {
  expect(el).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.theme = { name: "Den", scheme: "dark", palette: themePalette("Den", "dark") };
  mocks.windowDims = { width: 390, height: 844, scale: 3, fontScale: 1 };
  mocks.params = {};
  mocks.push.mockReset();
  mocks.replace.mockReset();
  mocks.back.mockReset();
  mocks.navigate.mockReset();
  mocks.canGoBack.mockReset().mockReturnValue(true);
  mocks.openBrowser.mockReset().mockResolvedValue({ type: "opened" });
  mocks.copyClipboard.mockReset().mockResolvedValue(true);
  mocks.asyncStorageSet.mockReset().mockResolvedValue(undefined);
  ((await import("react-native")).Alert.alert as ReturnType<typeof vi.fn>).mockReset();

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

describe("PRO-643: Stats & Usage Screen + Host Resources Monitor", () => {
  it("opens with what is left of the limits and the last seven days, and keeps all the activity one press away", async () => {
    const statsUsage = vi.fn(async () => SAMPLE_USAGE);
    const statusQuotas = vi.fn(async () => SAMPLE_QUOTAS);
    const statusResources = vi.fn(async () => SAMPLE_RESOURCES);
    const statusKillProcess = vi.fn(async ({ processId }: { processId: string }) => ({
      ok: true as const,
      value: { processId, killed: true, confirmation: null },
    }));

    mocks.app = {
      activeHost: HOST_MAC,
      api: {
        hasStatsResources: vi.fn(async () => true),
        deviceScope: vi.fn(async () => "driver"),
        statsUsage,
        statusQuotas,
        statusResources,
        statusKillProcess,
      },
    };

    await render(<StatsScreen />);
    await settle();

    // What is left, the limit that ends first as the figure of the page.
    expect(byId("usage-headline")!.textContent).toContain("12% left");
    expect(byId("usage-headline")!.textContent).toContain("Codex");
    expect(byId("quota-account-acct-claude-1")!.textContent).toContain("32% left");
    expect(byId("quota-account-acct-codex-1")!.textContent).toContain("12% left");
    expect(byId("quota-account-acct-codex-1")!.textContent).toContain("2 reset credits left");
    // Seven days, two of them used before today: their sum, not the range's.
    expect(byId("usage-week")!.textContent).toContain("7.8M tokens");
    expect(container.textContent).not.toContain("48.6M");

    await click(byId("stats-more"));
    expect(container.textContent).toContain("Last 30 days");
    expect(container.textContent).toContain("48.6M");
    expect(container.textContent).toContain("$142.80");
    expect(container.textContent).toContain("76% cache hit");
    // 15-week contribution heatmap grid
    expect(container.querySelectorAll("[data-testid^='heatmap-week-']")).toHaveLength(15);
    await click(byId("heatmap-cell-2026-12-10"));
    expect(byId("stats-heatmap-selection")!.textContent).toContain("2026-12-10");
    expect(byId("stats-heatmap-selection")!.textContent).toContain("4.1M tokens");

    // Provider breakdown
    expect(byId("stats-provider-claude")!.textContent).toContain("Claude Opus 4.6");
    expect(byId("stats-provider-codex")!.textContent).toContain("$22.20");

    // Open Host Resources Sheet and kill orphaned process with confirmation
    await click(byId("stats-open-resources"));
    await settle();
    expect(byId("host-resources-sheet")).not.toBeNull();
    // Raw OS paths and PIDs must never appear
    expect(container.textContent).not.toContain("/Users/dev/bin");
    expect(container.textContent).not.toContain("48102");
    expect(sanitizeProcessDisplayLabel("/usr/bin/node PID 9912")).toBe("node");

    await click(byId("host-process-action-proc-orphan-2"));
    expect(byId("host-process-confirm-proc-orphan-2")).not.toBeNull();
    await click(byId("host-process-confirm-yes-proc-orphan-2"));
    await settle();
    expect(statusKillProcess).toHaveBeenCalledWith({ processId: "proc-orphan-2", confirmed: true });
    expect(byId("host-process-row-proc-orphan-2")).toBeNull();
  });

  it("starts over with the other machine's usage when the page stays open while another one is chosen", async () => {
    const api = { hasStatsResources: vi.fn(async () => true), deviceScope: vi.fn(async () => "driver"), statsUsage: vi.fn(async () => SAMPLE_USAGE), statusQuotas: vi.fn(async () => SAMPLE_QUOTAS), statusResources: vi.fn(async () => SAMPLE_RESOURCES) };
    mocks.app = { activeHost: HOST_MAC, connectionStage: "connected", api };
    await render(<StatsScreen />);
    await settle();
    expect(byId("usage-headline")).not.toBeNull();

    // The same api object talks to the next machine, which is not reached yet.
    mocks.app = { activeHost: { ...HOST_MAC, id: "another" }, connectionStage: "connecting", api };
    await render(<StatsScreen />);
    await settle();
    expect(byId("usage-headline")).toBeNull();
    expect(container.textContent).toContain("Waiting for");
    expect(api.statusQuotas).toHaveBeenCalledTimes(1);

    mocks.app = { ...mocks.app, connectionStage: "connected" };
    await render(<StatsScreen />);
    await settle();
    expect(api.statusQuotas).toHaveBeenCalledTimes(2);
    expect(byId("usage-headline")).not.toBeNull();
  });

  it("gates Host Resources button on Machines tab by hasStatsResources and enforces view-only mode", async () => {
    const statusKillProcess = vi.fn();
    mocks.app = {
      ready: true,
      session: null,
      hosts: [HOST_MAC],
      accountHosts: [],
      availableHosts: [],
      accountMachinePrefs: {},
      installationState: "ready",
      activeHost: HOST_MAC,
      connectionStage: "connected",
      sessions: SAMPLE_SESSIONS,
      loadingMachines: false,
      error: null,
      clearError: vi.fn(),
      refreshMachines: vi.fn(async () => undefined),
      api: {
        canDrive: vi.fn(async () => false),
        hasStatsResources: vi.fn(async () => true),
        deviceScope: vi.fn(async () => "viewer"),
        statusResources: vi.fn(async () => SAMPLE_RESOURCES),
        statusKillProcess,
        hasMultiMachineTransfer: vi.fn(async () => false),
        onFeaturesChanged: () => () => undefined,
      },
    };

    await render(<MachinesScreen />);
    await settle();
    expect(byId("machines-host-resources-trigger")).not.toBeNull();

    await click(byId("machines-host-resources-trigger"));
    await settle();
    expect(byId("host-resources-sheet")).not.toBeNull();
    expect(byId("host-resources-scope-badge")!.textContent).toBe("View only");
    expect(byId("host-resources-readonly-notice")).not.toBeNull();
    expect(byId("host-process-action-proc-orphan-2")).toBeNull();
    expect(statusKillProcess).not.toHaveBeenCalled();

    // Renders cleanly in Light Den theme as well
    mocks.theme = { name: "Den", scheme: "light", palette: themePalette("Den", "light") };
    await render(
      <HostResourcesSheet
        visible
        api={mocks.app.api}
        hostName="MacBook Pro"
        onClose={vi.fn()}
      />,
    );
    await settle();
    expect(byId("host-resources-sheet")).not.toBeNull();
  });
});

describe("PRO-643: Organization Members & Ownership Transfer", () => {
  it("lists members, invites, updates roles, removes members, and transfers ownership when capability-gated", async () => {
    const calls: { method: string; url: string; body: any }[] = [];
    const api = new CloudApi({
      origin: "https://login.example",
      accessToken: async () => "token",
      fetch: (async (input: any, init: any) => {
        const call = {
          method: init.method ?? "GET",
          url: String(input),
          body: init.body ? JSON.parse(init.body) : undefined,
        };
        calls.push(call);
        if (call.url.endsWith("/capabilities")) {
          return new Response(
            JSON.stringify({
              organizations: [{ orgId: "org-1", name: "Procyon Labs", role: "owner", isPersonal: false }],
              capabilities: {
                flags: {
                  [ORG_MEMBERS_MANAGE_CAPABILITY]: true,
                  [ORG_OWNERSHIP_TRANSFER_CAPABILITY]: true,
                },
              },
            }),
          );
        }
        if (call.url.endsWith("/cloud-providers")) return new Response(JSON.stringify({ providers: [] }));
        if (call.url.endsWith("/cloud-workspace-credentials")) return new Response(JSON.stringify({ credentials: [] }));
        if (call.method === "GET" && call.url.endsWith("/members")) {
          return new Response(
            JSON.stringify({
              members: [
                { userId: "u-owner", email: "paresh@procyon.dev", displayName: "Paresh Dudhat", role: "owner" },
                { userId: "u-maya", email: "maya@procyon.dev", displayName: "Maya Chen", role: "member" },
                { userId: "u-devon", email: "devon@procyon.dev", displayName: "Devon Brooks", role: "member" },
              ],
            }),
          );
        }
        if (call.method === "POST" && call.url.endsWith("/members/invitations")) {
          return new Response(
            JSON.stringify({
              invitation: { id: "inv-1", email: call.body.email, role: call.body.role, status: "pending" },
            }),
            { status: 201 },
          );
        }
        if (call.method === "PATCH" && call.url.endsWith("/members/u-maya")) {
          return new Response(
            JSON.stringify({
              member: { userId: "u-maya", email: "maya@procyon.dev", displayName: "Maya Chen", role: call.body.role },
            }),
          );
        }
        if (call.method === "DELETE" && call.url.endsWith("/members/u-devon")) {
          return new Response(null, { status: 204 });
        }
        if (call.method === "POST" && call.url.endsWith("/transfer-ownership")) {
          return new Response(
            JSON.stringify({
              organizationId: "org-1",
              previousOwnerUserId: "u-owner",
              newOwnerUserId: call.body.targetUserId,
              transferred: true,
            }),
          );
        }
        throw new Error(`Unhandled ${call.method} ${call.url}`);
      }) as typeof fetch,
    });

    await api.organizations();
    mocks.params = { orgId: "org-1" };
    mocks.catalog = { api, refresh: vi.fn(async () => undefined), deleteOrganization: vi.fn() };
    mocks.snapshot = {
      organizations: [{ organization: { orgId: "org-1", name: "Procyon Labs", role: "owner", isPersonal: false } }],
      saved: false,
      deletesOrganizations: false,
    };

    await render(<OrganizationScreen />);
    await settle();

    expect(byId("org-members-section")).not.toBeNull();
    expect(byId("org-member-row-u-maya")!.textContent).toContain("Maya Chen");

    // 1. Invite member
    await click(byId("org-invite-toggle"));
    await typeInto(byId("org-invite-email"), "samira@procyon.dev");
    await click(byId("org-invite-role-admin"));
    await click(byId("org-invite-submit"));
    await settle();
    expect(byId("org-pending-invite-samira@procyon.dev")).not.toBeNull();

    // 2. Promote Maya to Admin
    await click(byId("org-member-role-btn-u-maya"));
    await click(byId("org-member-set-role-u-maya-admin"));
    await settle();
    expect(byId("org-member-role-btn-u-maya")!.textContent).toBe("Admin");

    // 3. Remove Devon with confirmation
    await click(byId("org-member-remove-btn-u-devon"));
    expect(byId("org-member-remove-confirm-u-devon")).not.toBeNull();
    await click(byId("org-member-remove-yes-u-devon"));
    await settle();
    expect(byId("org-member-row-u-devon")).toBeNull();

    // 4. Transfer Ownership to Maya
    expect(byId("org-transfer-ownership-card")).not.toBeNull();
    await click(byId("org-transfer-target-u-maya"));
    await click(byId("org-transfer-begin"));
    await typeInto(byId("org-transfer-confirm-input"), "Procyon Labs");
    await click(byId("org-transfer-confirm-submit"));
    await settle();
    expect(calls.some((c) => c.url.endsWith("/transfer-ownership") && c.body.newOwnerUserId !== "x" && c.body.targetUserId === "u-maya")).toBe(true);
    expect(byId("org-transfer-success")!.textContent).toContain("Ownership transferred to Maya Chen");
  });
});

describe("PRO-643: Multi-Field Compute Provider & Guided Disconnect Disposition", () => {
  it("opens DisconnectProviderSheet on 409 disposition_required and sends selected disposition", async () => {
    const calls: { method: string; url: string; body: any }[] = [];
    const hetzner = {
      id: "hetzner",
      displayName: "Hetzner Cloud",
      availability: "available",
      canManage: true,
      capabilities: { releaseDisposition: "archived" },
      connection: { state: "connected", connectedAt: 1000, lastValidatedAt: 1000, credentialFingerprint: "sha256:abcd" },
      descriptor: {
        id: "hetzner",
        label: "Hetzner Cloud",
        icon: "server",
        order: 1,
        description: "EU dedicated cloud",
        billing: "Billed by Hetzner",
        billedByProvider: true,
        listed: true,
        credentialSource: "organization",
        credentialFields: [
          { name: "accountId", kind: "text", label: "Account ID" },
          { name: "apiToken", kind: "secret", label: "API Token" },
        ],
        capabilities: { pauseResumeWithMemory: false, stopStart: true, snapshots: true, exec: true, computeRunsUntilStopped: false },
        offering: { locations: "required", sources: "none", machineClasses: "catalog", pricingSource: "estimate", suspendedBilling: "none" },
        allowedIdleSuspendMinutes: [15],
        allowedRetentionDays: [7, 30],
      },
    };

    const api = new CloudApi({
      origin: "https://login.example",
      accessToken: async () => "token",
      fetch: (async (input: any, init: any) => {
        const call = {
          method: init.method ?? "GET",
          url: String(input),
          body: init.body ? JSON.parse(init.body) : undefined,
        };
        calls.push(call);
        if (call.method === "GET" && call.url.endsWith("/cloud-providers")) {
          return new Response(JSON.stringify({ providers: [hetzner] }));
        }
        if (call.method === "GET" && call.url.endsWith("/cloud-providers/hetzner")) {
          return new Response(
            JSON.stringify({
              provider: "hetzner",
              state: "connected",
              canManage: true,
              resources: [
                {
                  id: "ws-1",
                  name: "api-staging",
                  state: "ready",
                  kind: "workspace",
                  cleanupRequired: true,
                  currency: "EUR",
                  activeHourlyMicros: 11_300,
                  suspendedMonthlyMicros: 500_000,
                  releaseDisposition: "archived",
                  operationState: null,
                },
              ],
            }),
          );
        }
        if (call.method === "POST" && call.url.endsWith("/cloud-providers/hetzner/disconnect")) {
          if (!call.body?.disposition) {
            return new Response(JSON.stringify({ error: "cloud_provider_disposition_required" }), { status: 409 });
          }
          return new Response(
            JSON.stringify({
              provider: "hetzner",
              state: "not-connected",
              canManage: true,
              disconnectDisposition: call.body.disposition,
            }),
          );
        }
        throw new Error(`Unhandled ${call.method} ${call.url}`);
      }) as typeof fetch,
    });

    mocks.params = { orgId: "org-1", providerId: "hetzner" };
    mocks.catalog = { api };
    mocks.snapshot = { organizations: [{ organization: { orgId: "org-1", name: "Procyon", role: "owner" } }] };

    await render(<ComputeProviderScreen />);
    await settle();

    const alert = (await import("react-native")).Alert.alert as ReturnType<typeof vi.fn>;
    await click(byId("provider-disconnect"));
    await act(async () => { alert.mock.calls[0]![2][1].onPress(); });
    await settle();

    // Guided DisconnectProviderSheet opens with active workspace list & options
    expect(byId("disconnect-disposition-sheet")).not.toBeNull();
    expect(byId("disconnect-disposition-sheet")!.textContent).toContain("api-staging");
    await click(byId("disconnect-option-archive"));
    await click(byId("disconnect-sheet-confirm"));
    await settle();

    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/cloud-providers/hetzner/disconnect") &&
          c.body?.disposition === "archive",
      ),
    ).toBe(true);
    expect(mocks.back).toHaveBeenCalledTimes(1);
    expect(PROVIDER_DISCLOSURE_VERSION).toBeTruthy();
  });
});

describe("PRO-643: Previews & Remote Visual Snapshot Sheet", () => {
  it("lists preview URLs with allowlisted Open/Copy and displays read-only Visual Snapshot with manual Refresh", async () => {
    const portsList = vi.fn(async () => ({ sessionId: "s-1", ports: SAMPLE_PORTS }));
    const visualSnapshot = vi.fn(async () => SAMPLE_SNAPSHOT);
    const hostApi = {
      hasPreviewsSnapshots: vi.fn(async () => true),
      portsList,
      visualSnapshot,
    };

    await render(
      <PreviewsSnapshotsSheet
        visible
        hostApi={hostApi}
        sessionId="s-1"
        sessionTitle="feat/checkout-v2"
        hostName="MacBook Pro"
        onClose={vi.fn()}
      />,
    );
    await settle();

    expect(byId("preview-port-port-cloud-3000")).not.toBeNull();
    expect(byId("preview-port-open-port-cloud-3000")).not.toBeNull();
    // Non-HTTP tcp:// port must NOT offer Open in browser, and path must be sanitized
    expect(byId("preview-port-open-port-tcp-5432")).toBeNull();
    expect(container.textContent).not.toContain("/usr/local/bin/");

    await click(byId("preview-port-open-port-cloud-3000"));
    expect(mocks.openBrowser).toHaveBeenCalledWith("https://pr-418.preview.terminalx.dev");

    await click(byId("preview-port-copy-port-cloud-3000"));
    expect(mocks.copyClipboard).toHaveBeenCalledWith("https://pr-418.preview.terminalx.dev");

    // Switch to Visual Snapshot tab
    await click(byId("previews-tab-snapshot"));
    expect(byId("previews-snapshot-panel")).not.toBeNull();
    const img = byId("snapshot-image") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/jpeg;base64,AQIDBA==");

    // Switch source & manual refresh
    await click(byId("snapshot-source-simulator"));
    await settle();
    expect(visualSnapshot).toHaveBeenCalledWith(expect.objectContaining({ source: "simulator" }));

    const prevCalls = visualSnapshot.mock.calls.length;
    await click(byId("snapshot-manual-refresh"));
    await settle();
    expect(visualSnapshot.mock.calls.length).toBeGreaterThan(prevCalls);
  });
});

describe("PRO-643: iPad AdaptiveSplitLayout, WidgetPreviewCard, app.json & Share Extension", () => {
  it("switches AdaptiveSplitLayout between compact phone and split iPad layouts and enables tablet config in app.json", async () => {
    expect(appConfig.expo.orientation).toBe("default");
    expect(appConfig.expo.ios.supportsTablet).toBe(true);

    // Compact viewport (390px)
    await render(
      <AdaptiveSplitLayout
        dimensions={{ width: 390, height: 844 }}
        master={<div data-testid="master-pane">Sessions</div>}
        detail={<div data-testid="detail-pane">Chat</div>}
      />,
    );
    expect(byId("master-pane")).not.toBeNull();
    expect(byId("detail-pane")).toBeNull();

    // iPad / Landscape viewport (1180px)
    await render(
      <AdaptiveSplitLayout
        dimensions={{ width: 1180, height: 820 }}
        master={<div data-testid="master-pane">Sessions</div>}
        detail={<div data-testid="detail-pane">Chat</div>}
        auxiliary={<div data-testid="aux-pane">Diff</div>}
      />,
    );
    expect(byId("master-pane")).not.toBeNull();
    expect(byId("detail-pane")).not.toBeNull();
    expect(byId("aux-pane")).not.toBeNull();
  });

  it("enforces Lock-Screen privacy redaction in WidgetPreviewCard and syncs bounded JSON", async () => {
    const items: UnifiedDashboardItem[] = [
      {
        key: "host:s-1",
        source: "host",
        lane: "needs_you",
        urgency: 0,
        time: 1000,
        title: "Secret payroll migration",
        name: "Secret payroll migration",
        project: "finance-core",
        statusLabel: "Approve bash rm",
        needsYou: true,
        archived: false,
        origin: { kind: "host", hostId: "h-1", hostName: "CEO-MacBook" },
        hostRow: { sessionId: "s-1", tabId: "t-1" } as any,
      } as unknown as UnifiedDashboardItem,
    ];

    await render(
      <WidgetPreviewCard
        source={items}
        privacyMode="nothing"
        autoSync
        nowMs={123456}
      />,
    );
    await settle();

    // "nothing" mode must hide session title, project, and host name
    expect(container.textContent).toContain("1 session needs you");
    expect(container.textContent).not.toContain("Secret payroll migration");
    expect(container.textContent).not.toContain("CEO-MacBook");
    expect(container.textContent).not.toContain("finance-core");
    expect(mocks.asyncStorageSet).toHaveBeenCalledWith(
      WIDGET_SNAPSHOT_STORAGE_KEY,
      expect.any(String),
    );
    const savedPayload = mocks.asyncStorageSet.mock.calls[0]![1] as string;
    expect(savedPayload).not.toContain("Secret payroll migration");

    // "sessionName" mode shows title but hides host/project
    await render(<WidgetPreviewCard source={items} privacyMode="sessionName" nowMs={123456} />);
    expect(container.textContent).toContain("Secret payroll migration");
    expect(container.textContent).not.toContain("CEO-MacBook");
  });

  it("routes terminalx://share?... via +native-intent to ShareTargetScreen and sends to active or new session", async () => {
    // +native-intent routing
    const shareLink =
      "terminalx://share?title=Bug+418&text=Investigate+spike&url=https://github.com/procyon/app/issues/418&url=javascript:alert(1)&image=file:///var/mobile/private/crash.png";
    const redirected = redirectSystemPath({ path: shareLink, initial: true });
    expect(redirected).toBe(`/share?rawUrl=${encodeURIComponent(shareLink)}`);
    expect(redirectSystemPath({ path: "terminalx://auth/callback?code=1", initial: true })).toBeNull();
    expect(redirectSystemPath({ path: "terminalx://pair?code=123", initial: false })).toBe(
      "terminalx://pair?code=123",
    );

    const sendSession = vi.fn(async () => ({ sent: true as const, queued: false }));
    mocks.params = { rawUrl: shareLink };
    mocks.app = {
      activeHost: HOST_MAC,
      sessions: SAMPLE_SESSIONS,
      api: { sendSession },
    };

    await render(<ShareTargetScreen />);
    await settle();

    // Unsafe javascript: URL dropped & private path never displayed
    expect(byId("share-dropped-notice")).not.toBeNull();
    expect(container.textContent).toContain("crash.png");
    expect(container.textContent).not.toContain("/var/mobile/private/");
    expect(container.textContent).not.toContain("javascript:");

    // Send to active session
    await click(byId("share-send-btn"));
    await settle();
    expect(sendSession).toHaveBeenCalledWith(
      "tab-claude-1",
      expect.stringContaining("https://github.com/procyon/app/issues/418"),
    );
    expect(mocks.replace).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: { sessionId: "s-stats", tabId: "tab-claude-1" },
    });

    // Switch target to Start new session
    mocks.replace.mockReset();
    await click(byId("share-target-new"));
    await click(byId("share-send-btn"));
    await settle();
    expect(mocks.replace).toHaveBeenCalledWith({
      pathname: "/session/new",
      params: { prompt: expect.stringContaining("Bug 418") },
    });
  });
});
