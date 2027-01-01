// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogSnapshot } from "@mobile/cloud/catalog";
import type {
  SessionSummary,
  SshFleetListResult,
  TransferJobStatus,
  TransferTargetsResult,
} from "@mobile/data/host-api";
import type { StoredHost } from "@mobile/store/hosts";
import type { HostPoolSnapshot } from "@mobile/transport/host-pool";
import { themePalette } from "@mobile/ui/theme";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  theme: { name: "Den" as const, palette: {} as any },
  catalog: null as any,
  cloudSnapshot: {
    organizations: [],
    loading: false,
    error: null,
    refreshedAt: 1,
    saved: false,
    titles: {},
    deletesOrganizations: false,
  } as CatalogSnapshot,
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: () => mocks.cloudSnapshot,
}));
vi.mock("@mobile/ui/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mobile/ui/theme")>();
  return {
    ...actual,
    useTheme: () => ({ palette: mocks.theme.palette, name: mocks.theme.name, setName: vi.fn() }),
  };
});
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  useRouter: () => ({
    push: mocks.push,
    replace: mocks.replace,
    navigate: mocks.navigate,
    dismissTo: vi.fn(),
  }),
}));
vi.mock("expo-camera", () => ({
  useCameraPermissions: () => [{ granted: true }, vi.fn()],
  CameraView: () => null,
}));
vi.mock("@mobile/ui/PairingScanner", () => ({
  PairingScanner: () => <div data-testid="pairing-scanner" />,
}));
vi.mock("@mobile/ui/Spinner", () => ({
  Spinner: ({ testID }: { testID?: string }) => <span data-testid={testID ?? "spinner"} />,
}));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }),
}));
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
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, testID }: any) => (
    <button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
  Card: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
  Screen: ({ children, titleActions }: any) => (
    <div>
      {titleActions}
      {children}
    </div>
  ),
  SectionTitle: ({ children }: any) => <h2>{children}</h2>,
  EmptyState: ({ title, detail }: any) => (
    <div>
      {title} {detail}
    </div>
  ),
  StatusDot: () => null,
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: any) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>
      {children}
    </div>
  );
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    AppState: { currentState: "active" },
    Linking: { openURL: vi.fn(async () => undefined) },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    ActivityIndicator: () => <span data-testid="spinner" />,
    RefreshControl: () => null,
    Platform: { OS: "ios", select: (obj: any) => obj.ios ?? obj.default },
    Alert: { alert: vi.fn() },
    ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
    useColorScheme: () => "dark",
    Modal: ({ visible, children }: any) => (visible ? <div data-modal="true">{children}</div> : null),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Pressable: ({
      children,
      onPress,
      onLongPress,
      disabled,
      accessibilityLabel,
      accessibilityState,
      testID,
    }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        onClick={(event) => {
          event.stopPropagation();
          onPress?.({ stopPropagation: () => event.stopPropagation() });
        }}
        onContextMenu={
          onLongPress
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                onLongPress();
              }
            : undefined
        }
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    TextInput: ({ value, onChangeText, accessibilityLabel, placeholder }: any) => (
      <input
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value}
        onInput={(event) => onChangeText?.(event.currentTarget.value)}
      />
    ),
    Switch: ({ value, onValueChange, accessibilityLabel, testID, disabled }: any) => (
      <input
        type="checkbox"
        role="switch"
        data-testid={testID}
        aria-label={accessibilityLabel}
        disabled={disabled}
        checked={!!value}
        onChange={(event) => onValueChange?.(event.currentTarget.checked)}
      />
    ),
    SectionList: ({
      testID,
      sections,
      renderItem,
      renderSectionHeader,
      ListHeaderComponent,
      ListEmptyComponent,
      ListFooterComponent,
    }: any) => (
      <div data-testid={testID}>
        {ListHeaderComponent}
        {sections.length
          ? sections.map((section: any) => (
              <div key={section.key} data-section={section.key}>
                {renderSectionHeader?.({ section })}
                {section.data.map((item: any, index: number) => (
                  <div key={item.key}>{renderItem({ item, index, section })}</div>
                ))}
              </div>
            ))
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});

import { hostIdForPublicKey } from "@mobile/pairing/contracts";
import SessionsScreen from "../app/(tabs)/sessions";
import MachinesScreen from "../app/(tabs)/index";
import { TransferWorkspaceSheet } from "@mobile/components/fleet/TransferWorkspaceSheet";

const HOST_MAC: StoredHost = {
  id: "host-mac-studio",
  label: "Mac Studio",
  hostName: "Mac Studio",
  publicKeyB64: "pk-mac-studio",
  endpoint: "ws://10.0.0.10:6768",
  lastConnectedAt: 300,
  platform: "macos",
  headless: false,
  provenance: { kind: "explicit" },
};

const HOST_LINUX: StoredHost = {
  id: "host-prod-runner",
  label: "prod-runner-01",
  hostName: "prod-runner-01",
  publicKeyB64: "pk-prod-runner",
  endpoint: "ws://10.0.0.20:6768",
  lastConnectedAt: 200,
  platform: "linux",
  headless: true,
  provenance: { kind: "explicit" },
};

const HOST_OFFLINE: StoredHost = {
  id: "host-gpu-box",
  label: "gpu-box-02",
  hostName: "gpu-box-02",
  publicKeyB64: "pk-gpu-box",
  endpoint: "ws://10.0.0.30:6768",
  lastConnectedAt: 100,
  platform: "linux",
  headless: true,
  provenance: { kind: "explicit" },
};

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    project: "raccoon",
    worktree: `wt-${id}`,
    branch: `feat/${id}`,
    modified: "2026-12-11T10:00:00Z",
    tabs: [{ id: `${id}-t1`, harness: "claude", status: "idle" }],
    ...overrides,
  };
}

function makeFakePool(snapshot: HostPoolSnapshot) {
  const listeners = new Set<() => void>();
  let current = snapshot;
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => current,
    setSnapshot(next: HostPoolSnapshot) {
      current = next;
      for (const listener of listeners) listener();
    },
    refreshAllSecondaries: vi.fn(async () => undefined),
    getApi: (_id: string): any => null,
  };
}

function makeCloudSnapshot(): CatalogSnapshot {
  return {
    organizations: [
      {
        organization: { orgId: "org-1", name: "ProcyonLabs", slug: "procyon", role: "admin" } as any,
        loaded: true,
        error: null,
        workspaces: [
          {
            workspace: {
              id: "ws-live-1",
              orgId: "org-1",
              name: "api-gateway-prod",
              provider: "daytona",
              providerDescriptor: { label: "Daytona" },
              state: "running",
              lastActivityAt: Date.now() - 60_000,
              repositories: [{ fullName: "procyon/api-gateway", primary: true }],
              runtimeActivity: { stale: false, pendingApprovals: 1, activeTurns: 0 },
            } as any,
            latestOperation: null,
          },
          {
            workspace: {
              id: "ws-stopped-2",
              orgId: "org-1",
              name: "billing-worker-staging",
              provider: "daytona",
              providerDescriptor: { label: "Daytona" },
              state: "stopped",
              lastActivityAt: Date.now() - 7_200_000,
              repositories: [{ fullName: "procyon/billing-worker", primary: true }],
            } as any,
            latestOperation: null,
          },
        ],
      },
    ],
    loading: false,
    error: null,
    refreshedAt: Date.now(),
    saved: false,
    titles: {},
    deletesOrganizations: false,
  };
}

const SAMPLE_FLEET: SshFleetListResult = {
  pairedMachines: [
    {
      machineId: "host-prod-runner",
      name: "prod-runner-01",
      os: "linux",
      version: "0.9.4",
      route: "direct",
      lastRoute: "direct",
      lastSeenAt: Date.now() - 10_000,
      hasSsh: true,
      sshTarget: "ubuntu@10.24.0.18",
      sshPort: 22,
      tunnelActive: true,
      tunnelHealthy: true,
    },
    {
      machineId: "host-gpu-box",
      name: "gpu-box-02",
      os: "linux",
      version: "0.9.4",
      route: "relay",
      lastRoute: null,
      lastSeenAt: Date.now() - 600_000,
      hasSsh: true,
      sshTarget: "ml@10.24.0.99",
      sshPort: 22,
      tunnelActive: false,
      tunnelHealthy: false,
    },
  ],
  tunnels: [
    {
      tunnelId: "tun-1",
      target: "ubuntu@10.24.0.18",
      remotePort: 6768,
      alive: true,
      healthy: true,
      latencyMs: 14,
    },
  ],
  discoveredHosts: [
    {
      alias: "ml-train-h100",
      hostName: "h100.internal",
      user: "dev",
      port: 22,
      hasIdentityFile: true,
      proxyJump: "bastion",
    },
  ],
};

const SAMPLE_TARGETS: TransferTargetsResult = {
  sessionId: "s-mac-1",
  sourceProjectName: "raccoon",
  sourceBranch: "feat/oauth-refresh",
  targets: [
    {
      id: "host-prod-runner",
      kind: "ssh_machine",
      name: "prod-runner-01",
      os: "linux",
      available: true,
      route: "direct",
      sshTarget: "ubuntu@10.24.0.18",
      lastSeenAt: Date.now() - 5_000,
    },
    {
      id: "host-gpu-box",
      kind: "machine",
      name: "gpu-box-02",
      os: "linux",
      available: false,
      route: "relay",
      sshTarget: null,
      lastSeenAt: null,
    },
  ],
};

let root: Root;
let container: HTMLDivElement;

const render = (node: ReactNode) => act(async () => { root.render(node); });
const byTestId = (id: string) => container.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
const clickTestId = async (id: string) => {
  const el = byTestId(id);
  expect(el, `missing testID ${id}`).not.toBeNull();
  await act(async () => { el!.click(); });
};

function setupApp(options: {
  dashboardMode?: "host" | "all";
  hosts?: StoredHost[];
  activeHost?: StoredHost | null;
  sessions?: SessionSummary[];
  poolSnapshot?: HostPoolSnapshot;
  hasIssuesPipeline?: boolean;
  hasMultiMachineTransfer?: boolean;
  canDrive?: boolean;
  fleet?: SshFleetListResult;
  targets?: TransferTargetsResult;
  transferStatusResult?: { transfer: TransferJobStatus | null; transfers: TransferJobStatus[] };
} = {}) {
  const {
    dashboardMode = "host",
    hosts = [HOST_MAC, HOST_LINUX, HOST_OFFLINE],
    activeHost = HOST_MAC,
    sessions = [
      makeSession("s-mac-1", {
        title: "fix/oauth-refresh",
        branch: "fix/oauth-refresh",
        tabs: [{ id: "t-mac-1", harness: "claude", status: "waiting" }],
      }),
    ],
    hasIssuesPipeline = true,
    hasMultiMachineTransfer = true,
    canDrive = true,
    fleet = SAMPLE_FLEET,
    targets = SAMPLE_TARGETS,
    transferStatusResult = { transfer: null, transfers: [] },
  } = options;

  const poolSnapshot: HostPoolSnapshot =
    options.poolSnapshot ?? {
      foregroundHostId: activeHost?.id ?? null,
      appState: "active",
      idle: dashboardMode !== "all",
      maxSecondaryHosts: 4,
      orderedHostIds: [HOST_MAC.id, HOST_LINUX.id, HOST_OFFLINE.id],
      secondaryCount: 2,
      revision: 1,
      hosts: {
        [HOST_MAC.id]: {
          hostId: HOST_MAC.id,
          host: HOST_MAC,
          role: "foreground",
          stage: "connected",
          attempt: 0,
          transport: "direct",
          sessions,
          features: null,
          lastUpdatedAt: Date.now(),
          listed: true,
          epoch: 1,
          error: null,
          lightweight: false,
        },
        [HOST_LINUX.id]: {
          hostId: HOST_LINUX.id,
          host: HOST_LINUX,
          role: "secondary",
          stage: "connected",
          attempt: 0,
          transport: "relay",
          sessions: [
            makeSession("s-linux-1", {
              title: "PRO-636 Issues RPC",
              branch: "paresh/pro-636",
              tabs: [{ id: "t-linux-1", harness: "codex", status: "in_progress" }],
            }),
            makeSession("s-linux-pr", {
              title: "feat/live-updates",
              branch: "feat/live-updates",
              manualStatus: "in_review",
              tabs: [{ id: "t-linux-pr", harness: "claude", status: "idle" }],
            }),
          ],
          features: null,
          lastUpdatedAt: Date.now(),
          listed: true,
          epoch: 1,
          error: null,
          lightweight: true,
        },
        [HOST_OFFLINE.id]: {
          hostId: HOST_OFFLINE.id,
          host: HOST_OFFLINE,
          role: "secondary",
          stage: "unreachable",
          attempt: 3,
          transport: null,
          sessions: [
            makeSession("s-offline-1", {
              title: "cuda-kernel-bench",
              branch: "bench/cuda",
              tabs: [{ id: "t-off-1", harness: "claude", status: "idle" }],
            }),
          ],
          features: null,
          lastUpdatedAt: Date.now() - 600_000,
          listed: false,
          epoch: 0,
          error: null,
          lightweight: true,
        },
      },
    };

  const hostPool = makeFakePool(poolSnapshot);
  const setDashboardMode = vi.fn((next: "host" | "all") => {
    mocks.app = { ...mocks.app, dashboardMode: next };
  });

  const api = {
    features: vi.fn(async () => ({
      ...(hasIssuesPipeline ? { issuesPipeline: 1 } : {}),
      ...(hasMultiMachineTransfer ? { multiMachineTransfer: 1 } : {}),
    })),
    onFeaturesChanged: () => () => undefined,
    hasSessionLifecycle: vi.fn(async () => false),
    hasIssuesPipeline: vi.fn(async () => hasIssuesPipeline),
    hasMultiMachineTransfer: vi.fn(async () => hasMultiMachineTransfer),
    canDrive: vi.fn(async () => canDrive),
    pins: vi.fn(async () => false),
    cloudPins: vi.fn(async () => ({})),
    sshFleetList: vi.fn(async () => fleet),
    transferTargets: vi.fn(async () => targets),
    transferStatus: vi.fn(async () => transferStatusResult),
    transferStart: vi.fn(async (params: any) => ({
      ok: true as const,
      value: {
        transfer: {
          transferId: "tr-1",
          sessionId: params.sessionId,
          targetId: params.targetId,
          targetName: "prod-runner-01",
          projectName: "raccoon",
          branch: params.branch ?? "fix/oauth-refresh",
          kind: "gitBundle" as const,
          state: "transferring" as const,
          bytesTransferred: 12_500_000,
          totalBytes: 18_400_000,
          percent: 68,
          includeConversation: params.includeConversation ?? true,
          message: "Uploading direct to prod-runner-01",
          error: null,
          createdAt: "2026-12-11T10:00:00Z",
          updatedAt: "2026-12-11T10:00:05Z",
        },
      },
    })),
    transferCancel: vi.fn(async ({ transferId }: { transferId: string }) => ({
      ok: true as const,
      value: {
        transferId,
        cancelled: true,
        transfer: {
          transferId,
          sessionId: "s-mac-1",
          targetId: "host-prod-runner",
          targetName: "prod-runner-01",
          projectName: "raccoon",
          branch: "fix/oauth-refresh",
          kind: "gitBundle" as const,
          state: "cancelled" as const,
          bytesTransferred: 12_500_000,
          totalBytes: 18_400_000,
          percent: 68,
          includeConversation: true,
          message: "Transfer cancelled by user",
          error: null,
          createdAt: "2026-12-11T10:00:00Z",
          updatedAt: "2026-12-11T10:00:06Z",
        },
      },
    })),
  };

  mocks.app = {
    ready: true,
    session: { user: { userId: "u-1", email: "paresh@procyonlabs.io" } },
    hosts,
    accountHosts: [],
    availableHosts: [],
    accountMachinePrefs: {},
    installationState: "ready",
    activeHost,
    dashboardMode,
    setDashboardMode,
    hostPool,
    connectionStage: "connected",
    connectionAttempt: 0,
    connectionWaiting: false,
    online: true,
    loadingSessions: false,
    loadingMachines: false,
    sessions,
    logs: [],
    error: null,
    connection: { restart: vi.fn() },
    retryConnection: vi.fn(),
    refreshSessions: vi.fn(async () => undefined),
    refreshMachines: vi.fn(async () => undefined),
    clearError: vi.fn(),
    connectHost: vi.fn(async () => true),
    disconnectHost: vi.fn(),
    forgetHost: vi.fn(),
    renameHost: vi.fn(),
    reconnectHost: vi.fn(async () => undefined),
    api,
  };

  return { api, hostPool, setDashboardMode };
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.theme = { name: "Den", palette: themePalette("Den", "dark") };
  mocks.push.mockReset();
  mocks.replace.mockReset();
  mocks.navigate.mockReset();
  mocks.cloudSnapshot = makeCloudSnapshot();
  mocks.catalog = {
    getSnapshot: vi.fn(() => mocks.cloudSnapshot),
    refresh: vi.fn(async () => undefined),
    session: vi.fn(() => {
      throw new Error("CRITICAL INVARIANT VIOLATION: unified dashboard must never wake/open cloud session passively");
    }),
    resume: vi.fn(() => {
      throw new Error("CRITICAL INVARIANT VIOLATION: unified dashboard must never passively resume stopped cloud VM");
    }),
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PRO-637 Unified All Machines & Cloud Dashboard + MachineSwitcher (37.01, 37.02)", () => {
  it("shows 'All machines & Cloud' with connection pool badge in MachineSwitcher and switches into Unified mode", async () => {
    setupApp({ dashboardMode: "host" });
    await render(<SessionsScreen />);

    // Open MachineSwitcher dropdown
    const trigger = container.querySelector("button[aria-label='Switch machine, Mac Studio']") as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => { trigger.click(); });

    expect(byTestId("machine-switcher")).not.toBeNull();
    expect(byTestId("machine-switcher-pool-badge")?.textContent).toContain("Pool 2/3 online");
    expect(byTestId("switch-to-all")?.textContent).toContain("All machines and cloud");
    expect(byTestId("switch-to-all")?.textContent).toContain("2 cloud (0 auto-woken)");

    // Select "All machines & Cloud"
    await clickTestId("switch-to-all");
    expect(mocks.app.setDashboardMode).toHaveBeenCalledWith("all");

    // Re-render in unified mode
    await render(<SessionsScreen />);
    expect(byTestId("unified-switcher-trigger")?.textContent).toContain("All machines and cloud");
    expect(byTestId("unified-dashboard-list")).not.toBeNull();

    // Open switcher again while in "all" mode -> shows live telemetry strip
    await clickTestId("unified-switcher-trigger");
    expect(byTestId("machine-switcher-telemetry")?.textContent).toContain("1 foreground · 2 summary sync");
  });

  it("offers a computer picker before selecting sessions from All machines & Cloud", async () => {
    setupApp({ dashboardMode: "all" });
    await render(<SessionsScreen />);
    await clickTestId("sessions-menu");
    expect(byTestId("select-sessions")).toBeNull();
    await clickTestId("bulk-choose-machine");
    expect(byTestId("machine-switcher")).not.toBeNull();
    expect(byTestId("bulk-delete-sessions")).toBeNull();
  });

  it("renders 4 priority lanes (Needs you -> Working -> In review -> Done), By Machine toggle, origin pills, offline banners, and NEVER auto-wakes stopped Cloud Workspaces", async () => {
    setupApp({ dashboardMode: "all" });
    await render(<SessionsScreen />);

    // What needs the person is the front desk's, over the lanes, which keep their order.
    expect(byTestId("front-desk")).not.toBeNull();
    const sections = [...container.querySelectorAll("[data-section]")].map((el) =>
      el.getAttribute("data-section"),
    );
    expect(sections).toEqual(["lane:working", "lane:in_review", "lane:done"]);

    // Verify origin pills across local Mac, Linux server, Cloud Running, and Cloud Stopped
    expect(byTestId("waiting-row-s-mac-1")?.textContent).toContain("Mac Studio");
    expect(byTestId("origin-pill-host:host-prod-runner:s-linux-1")?.textContent).toContain("prod-runner-01");
    expect(byTestId("waiting-row-cloud:ws-live-1")?.textContent).toContain("cloud");
    expect(byTestId("origin-pill-cloud:org-1:ws-stopped-2")?.textContent).toContain("Cloud · Stopped");
    expect(byTestId("no-auto-wake-cloud:org-1:ws-stopped-2")?.textContent).toContain("No auto-wake");

    // CRITICAL INVARIANT: stopped cloud workspace was NEVER woken/resumed passively
    expect(mocks.catalog.session).not.toHaveBeenCalled();
    expect(mocks.catalog.resume).not.toHaveBeenCalled();

    // Tapping stopped cloud workspace navigates to /cloud/[workspaceId] without waking
    await clickTestId("unified-row-cloud:org-1:ws-stopped-2");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/cloud/[workspaceId]",
      params: { workspaceId: "ws-stopped-2", orgId: "org-1", title: "billing-worker-staging" },
    });
    expect(mocks.catalog.session).not.toHaveBeenCalled();
    expect(mocks.catalog.resume).not.toHaveBeenCalled();

    // Offline host banner + Retry button
    expect(byTestId("host-banner-host-gpu-box")?.textContent).toContain("gpu-box-02");
    expect(byTestId("host-banner-host-gpu-box")?.textContent).toContain("offline");
    await clickTestId("retry-host-host-gpu-box");
    expect(mocks.app.reconnectHost).toHaveBeenCalledWith("host-gpu-box");

    // Toggle to By machine / project grouping
    await clickTestId("sessions-menu");
    await clickTestId("group-by-machine");
    const machineSections = [...container.querySelectorAll("[data-section]")].map((el) =>
      el.getAttribute("data-section"),
    );
    expect(machineSections).toContain("host:host-mac-studio");
    expect(machineSections).toContain("host:host-prod-runner");
    expect(machineSections).toContain("cloud:org-1");

    // Toggle back to By status
    await clickTestId("sessions-menu");
    await clickTestId("group-by-status");
    const statusSections = [...container.querySelectorAll("[data-section]")].map((el) =>
      el.getAttribute("data-section"),
    );
    expect(statusSections).toEqual(["lane:working", "lane:in_review", "lane:done"]);
  });

  it("asks and answers in place for a computer that is not the one in use, and names the one that is away", async () => {
    setupApp({ dashboardMode: "all" });
    const { hostPool } = mocks.app;
    const snapshot = hostPool.getSnapshot();
    const waiting = makeSession("s-far", { title: "Nightly build", tabs: [{ id: "t-far", harness: "claude", status: "waiting" }], rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] } });
    const away = { ...snapshot, hosts: { ...snapshot.hosts, [HOST_LINUX.id]: { ...snapshot.hosts[HOST_LINUX.id], sessions: [waiting] } } };
    const respondPermission = vi.fn(async () => ({ answered: true }));
    const far = {
      features: async () => ({ questions: 1 }), canDrive: async () => true, respondPermission,
      tail: async () => ({ hasMore: false, events: [{ id: "e", sessionId: "s-far", tabId: "t-far", harness: "claude", seq: 1, ts: 1, payload: { type: "permission_requested", requestId: "r", toolUseId: "t", toolName: "Bash", input: { command: "pnpm install" }, options: [{ id: "yes", label: "Allow once", kind: "allow_once" }] } }] }),
    };
    mocks.app.hostPool = { ...hostPool, getSnapshot: () => away, getApi: (id: string) => (id === HOST_LINUX.id ? far : null) };
    await render(<SessionsScreen />);
    const row = byTestId("waiting-row-s-far");
    expect(row?.textContent).toContain("Nightly build · prod-runner-01");
    expect(row?.textContent).toContain("pnpm install");
    expect(byTestId("desk-note")?.textContent).toContain("gpu-box-02");
    await clickTestId("allow-s-far");
    expect(respondPermission).toHaveBeenCalledExactlyOnceWith("s-far", "t-far", "r", "yes");
    // Its row is on the desk, and not in a lane as well.
    expect(byTestId(`unified-row-host:${HOST_LINUX.id}:s-far`)).toBeNull();
  });

  it("says quietly that the only other computer is offline, and offers no look at it", async () => {
    setupApp({ dashboardMode: "host" });
    // The account's word on a computer counts only under the id that its key gives.
    const attic = { ...HOST_OFFLINE, publicKeyB64: "b2ZmbGluZS1rZXk=", id: hostIdForPublicKey("b2ZmbGluZS1rZXk=") };
    mocks.app.hosts = [HOST_MAC, attic];
    mocks.app.accountHosts = [{ hostId: attic.id, displayName: "gpu-box-02", platform: "linux", hostPublicKeyB64: attic.publicKeyB64, capabilities: [], reachability: "exited", lastSeenAt: null }];
    mocks.app.sessions = [makeSession("s-quiet", { title: "Quiet", tabs: [{ id: "t", harness: "claude", status: "idle" }] })];
    mocks.cloudSnapshot = { ...mocks.cloudSnapshot, organizations: [] };
    await render(<SessionsScreen />);
    expect(byTestId("desk-title")?.textContent).toBe("Nothing needs you so far");
    expect(byTestId("desk-note")?.textContent).toBe("gpu-box-02 is not connected, so what waits there is not known.");
    expect(byTestId("desk-look-at-all")).toBeNull();
    expect(byTestId("desk-look-again")).toBeNull();
  });

  it("does not say that nothing needs the person on one computer while there are others, and leads to all of them", async () => {
    setupApp({ dashboardMode: "host" });
    mocks.app.sessions = [makeSession("s-quiet", { title: "Quiet", tabs: [{ id: "t", harness: "claude", status: "idle" }] })];
    mocks.cloudSnapshot = { ...mocks.cloudSnapshot, organizations: [] };
    await render(<SessionsScreen />);
    expect(byTestId("desk-title")?.textContent).toBe("Nothing needs you so far");
    expect(byTestId("desk-note")?.textContent).toContain("prod-runner-01");
    await clickTestId("desk-look-at-all");
    expect(mocks.app.setDashboardMode).toHaveBeenCalledWith("all");
  });

  it("keeps New session off the rows where somebody decides: beside search then, over the list otherwise", async () => {
    setupApp({ dashboardMode: "host" });
    const labels = () => [...container.querySelectorAll("button")].map((item) => item.getAttribute("aria-label")).filter((label): label is string => ["Try again", "New session", "Search sessions", "View and more"].includes(label ?? ""));
    const asks = makeSession("s-asks", { title: "Asks", tabs: [{ id: "t", harness: "claude", status: "waiting" }] });
    const quiet = makeSession("s-quiet", { title: "Quiet", tabs: [{ id: "t", harness: "claude", status: "idle" }] });
    mocks.cloudSnapshot = { ...mocks.cloudSnapshot, organizations: [] };
    mocks.app = { ...mocks.app, sessions: [asks], connectionStage: "unreachable", connectionWaiting: true };
    await render(<SessionsScreen key="asks" />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    // In the order they are read aloud; Try again is a mark there, for want of room, and keeps its name.
    expect(labels()).toEqual(["Try again", "New session", "Search sessions", "View and more"]);
    mocks.app = { ...mocks.app, sessions: [quiet], connectionStage: "connected", connectionWaiting: false };
    await render(<SessionsScreen key="quiet" />);
    expect(labels()).toEqual(["Search sessions", "View and more", "New session"]);
  });

  it("activates secondary paired host seamlessly when tapping its session in Unified Dashboard", async () => {
    setupApp({ dashboardMode: "all" });
    await render(<SessionsScreen />);

    await clickTestId("unified-row-host:host-prod-runner:s-linux-1");
    expect(mocks.app.connectHost).toHaveBeenCalledWith(HOST_LINUX);
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: {
        sessionId: "s-linux-1",
        tabId: "t-linux-1",
        hostId: HOST_LINUX.id,
        title: "PRO-636 Issues RPC",
      },
    });
  });

  it("exposes compact Issues shortcut navigating to /issues when hasIssuesPipeline is enabled and hides it otherwise", async () => {
    setupApp({ dashboardMode: "all", hasIssuesPipeline: true });
    await render(<SessionsScreen />);

    await clickTestId("sessions-menu");
    expect(byTestId("sessions-issues-button")).not.toBeNull();
    await clickTestId("sessions-issues-button");
    expect(mocks.push).toHaveBeenCalledWith("/issues");

    // Older host without issuesPipeline hides the shortcut
    setupApp({ dashboardMode: "host", hasIssuesPipeline: false });
    await render(<SessionsScreen key="no-issues" />);
    await clickTestId("sessions-menu");
    expect(byTestId("filter-all")).not.toBeNull();
    expect(byTestId("sessions-issues-button")).toBeNull();
  });

  it("filters across machines and Cloud via search, switches back to single-host mode, and renders under Dark & Light Den themes", async () => {
    for (const mode of ["dark", "light"] as const) {
      mocks.theme = { name: "Den", palette: themePalette("Den", mode) };
      setupApp({ dashboardMode: "all" });
      await render(<SessionsScreen key={`theme-${mode}`} />);
      expect(byTestId("unified-dashboard-list")).not.toBeNull();
    }

    // Open search and filter to "billing" (matches stopped Cloud workspace only)
    const searchBtn = container.querySelector("button[aria-label='Search sessions']") as HTMLButtonElement;
    expect(searchBtn).not.toBeNull();
    await act(async () => { searchBtn.click(); });
    const input = container.querySelector("input[aria-label='Search sessions']") as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "billing");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(byTestId("unified-row-cloud:org-1:ws-stopped-2")).not.toBeNull();
    expect(byTestId("unified-row-host:host-mac-studio:s-mac-1")).toBeNull();

    // Switch back from "all" mode to a single machine via MachineSwitcher
    await clickTestId("unified-switcher-trigger");
    await clickTestId(`switch-to-${HOST_MAC.id}`);
    expect(mocks.app.setDashboardMode).toHaveBeenCalledWith("host");
  });
});

describe("PRO-637 SSH Fleet & Workspace Transfer Controls (37.02, 37.03)", () => {
  it("renders SSH Fleet section on Machines tab with tunnel health/latency, discovered SSH config hosts, and opens TransferWorkspaceSheet", async () => {
    const { api } = setupApp({ hasMultiMachineTransfer: true, canDrive: true });
    await render(<MachinesScreen />);

    expect(api.sshFleetList).toHaveBeenCalledWith({ includeDiscovered: true });
    expect(byTestId("ssh-fleet-section")).not.toBeNull();
    // Folded until it is asked for: these are machines of the machine, not the phone's own.
    expect(byTestId("ssh-fleet-health-host-prod-runner")).toBeNull();
    await clickTestId("ssh-fleet-toggle");

    // Paired SSH fleet machine health & latency badges
    expect(byTestId("ssh-fleet-health-host-prod-runner")?.textContent).toContain("Healthy · 14ms");
    expect(byTestId("ssh-fleet-health-host-gpu-box")?.textContent).toContain("Offline");

    // Discovered ~/.ssh/config host
    expect(byTestId("ssh-discovered-host-ml-train-h100")?.textContent).toContain("dev@h100.internal");
    expect(byTestId("ssh-discovered-host-ml-train-h100")?.textContent).toContain("via bastion");

    // Clicking Transfer opens TransferWorkspaceSheet pre-targeting prod-runner-01
    await clickTestId("fleet-transfer-host-prod-runner");
    expect(byTestId("transfer-workspace-sheet")).not.toBeNull();
    expect(byTestId("transfer-direct-notice")?.textContent).toContain(
      "never streams bundles through your phone",
    );

    // Offline target is disabled
    const offlineTarget = byTestId("transfer-target-host-gpu-box") as HTMLButtonElement;
    expect(offlineTarget.disabled).toBe(true);

    // Toggle options and start transfer
    const worktreeSwitch = byTestId("transfer-opt-worktree") as HTMLInputElement;
    await act(async () => { worktreeSwitch.click(); });
    await clickTestId("transfer-start-button");

    expect(api.transferStart).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s-mac-1",
        targetId: "host-prod-runner",
        includeUncommitted: true,
        includeConversation: true,
        createWorktree: false,
      }),
    );

    // Live transfer progress view tracks stage & percent and supports Cancel
    expect(byTestId("transfer-progress-view")).not.toBeNull();
    expect(byTestId("transfer-percent-badge")?.textContent).toBe("68%");
    expect(byTestId("transfer-stage-queued")).not.toBeNull();
    expect(byTestId("transfer-stage-packing")).not.toBeNull();
    expect(byTestId("transfer-stage-transferring")).not.toBeNull();
    expect(byTestId("transfer-stage-applying")).not.toBeNull();

    await clickTestId("transfer-cancel-button");
    expect(api.transferCancel).toHaveBeenCalledWith({ transferId: "tr-1" });
    expect(byTestId("transfer-terminal-card")?.textContent).toContain("Transfer cancelled");
  });

  it("hides SSH Fleet on older hosts and blocks Viewers from starting transfers", async () => {
    // Older host without multiMachineTransfer hides SSH Fleet completely
    setupApp({ hasMultiMachineTransfer: false, canDrive: true });
    await render(<MachinesScreen />);
    expect(byTestId("ssh-fleet-section")).toBeNull();

    // Viewer on transfer-capable host sees read-only notice inside TransferWorkspaceSheet
    const { api } = setupApp({ hasMultiMachineTransfer: true, canDrive: false });
    await render(
      <TransferWorkspaceSheet
        visible
        api={api as any}
        sourceHostName="Mac Studio"
        sessions={[makeSession("s-mac-1")]}
        onClose={vi.fn()}
      />,
    );
    expect(byTestId("transfer-viewer-notice")?.textContent).toContain("view-only");
    expect(byTestId("transfer-start-button")).toBeNull();
    expect(byTestId("transfer-cancel-button")).toBeNull();
  });

  it("renders completed transfer handoff card under both Dark and Light Den themes", async () => {
    const completedTransfer: TransferJobStatus = {
      transferId: "tr-done",
      sessionId: "s-mac-1",
      targetId: "host-prod-runner",
      targetName: "prod-runner-01",
      projectName: "raccoon",
      branch: "fix/oauth-refresh",
      kind: "gitBundle",
      state: "completed",
      bytesTransferred: 18_400_000,
      totalBytes: 18_400_000,
      percent: 100,
      includeConversation: true,
      message: "Transfer complete",
      error: null,
      createdAt: "2026-12-11T10:00:00Z",
      updatedAt: "2026-12-11T10:00:12Z",
    };

    const onOpenHost = vi.fn();
    for (const mode of ["dark", "light"] as const) {
      mocks.theme = { name: "Den", palette: themePalette("Den", mode) };
      const { api } = setupApp({
        hasMultiMachineTransfer: true,
        canDrive: true,
        transferStatusResult: { transfer: completedTransfer, transfers: [completedTransfer] },
      });
      await render(
        <TransferWorkspaceSheet
          key={mode}
          visible
          api={api as any}
          sourceHostName="Mac Studio"
          sessions={[makeSession("s-mac-1")]}
          onClose={vi.fn()}
          onOpenTransferredHost={onOpenHost}
        />,
      );
      expect(byTestId("transfer-complete-card")?.textContent).toContain("Transfer complete");
      expect(byTestId("transfer-complete-card")?.textContent).toContain("prod-runner-01");
    }

    await clickTestId("transfer-open-target-button");
    expect(onOpenHost).toHaveBeenCalledWith("host-prod-runner", "prod-runner-01");
  });

  it("opens server QR pairing when tapping Pair on a discovered ~/.ssh/config host", async () => {
    setupApp({ hasMultiMachineTransfer: true, canDrive: true });
    await render(<MachinesScreen />);
    await clickTestId("ssh-fleet-toggle");
    await clickTestId("pair-ssh-host-ml-train-h100");
    expect(byTestId("pairing-scanner")).not.toBeNull();
  });
});
