// @vitest-environment jsdom
import { extractChatArtifactsFromEvents } from "@mobile/data/use-artifacts-customizations";
import type { AgentEvent } from "@terminalx/portable/events";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountsListResult,
  ActionRunState,
  ActionsListResult,
  ArtifactContent,
  ArtifactSummary,
  ChatArtifactItem,
  CustomizationsListResult,
  DeviceScope,
  HostApi,
  DevicesListResult,
  MacSettings,
  NewSessionOptions,
  SetupStatusResult,
  TeamArtifactContent,
  TeamArtifactSummary,
  UpdaterStatusResult,
} from "@mobile/data/host-api";
import { clearAllMessageJumps, peekMessageJump } from "@mobile/state/message-jump";
import { MediaLinkContext } from "@mobile/ui/mediaLink";
import { themePalette } from "@mobile/ui/theme";
import { defaultSettings } from "@mobile/notifications/model";
import {
  hostAdminTone,
  mcpHealthMeta,
  sanitizeDisplayText,
} from "@mobile/components/host-admin/format";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  app: {} as any,
  theme: { name: "Den" as const, palette: {} as any, setName: vi.fn() },
  params: {} as Record<string, string | undefined>,
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  canGoBack: vi.fn(() => true),
  copy: vi.fn(async () => undefined),
  share: vi.fn(async () => ({ action: "sharedAction" })),
  notifications: null as any,
  nativeEnabled: false,
  nativeShare: vi.fn(async () => {}),
  nativePreview: vi.fn(async () => true),
}));

vi.mock("../modules/tx-media", () => ({ nativeMedia: () => mocks.nativeEnabled ? { share: mocks.nativeShare, preview: mocks.nativePreview } : null }));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => null,
  useCatalogSnapshot: () => ({ organizations: [] }),
}));
vi.mock("@mobile/ui/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mobile/ui/theme")>();
  return {
    ...actual,
    useTheme: () => ({
      palette: mocks.theme.palette,
      name: mocks.theme.name,
      setName: mocks.theme.setName,
    }),
  };
});
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    Stack: {
      Screen: ({ options }: { options?: { title?: string } }) => (
        <div data-testid="stack-screen-title">{options?.title ?? ""}</div>
      ),
    },
    useLocalSearchParams: () => mocks.params,
    useRouter: () => ({
      push: mocks.push,
      replace: mocks.replace,
      back: mocks.back,
      canGoBack: mocks.canGoBack,
    }),
    useFocusEffect: (cb: () => void) => {
      useEffect(() => {
        cb();
      }, []);
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: mocks.copy }));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { version: "0.2.32", ios: { buildNumber: "118" } } },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock("@mobile/notifications/store", () => ({
  useNotificationSettings: () => mocks.notifications,
}));
vi.mock("@mobile/ui/text-size", () => ({
  useLargeText: () => false,
  withTextSizePage: <T,>(Component: T) => Component,
  HEADING_MAX_POINTS: 28,
  HEADING_SENTENCE_MAX_POINTS: 22,
  LARGE_TITLE_MAX_SCALE: 1.4,
  maxScaleFor: () => 1.4,
}));
vi.mock("@mobile/ui/glass", () => ({
  Glass: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  GlassIconButton: ({ label, onPress, disabled, testID }: any) => (
    <button
      type="button"
      data-testid={testID}
      aria-label={label}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
  LargeTitle: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@mobile/ui/Markdown", async () => {
  const { useContext } = await import("react");
  const { MediaLinkContext: Ctx } = await import("@mobile/ui/mediaLink");
  return {
    Markdown: ({ text }: { text: string }) => {
      const openMedia = useContext(Ctx);
      return (
        <div data-testid="native-markdown" data-has-media-provider={openMedia ? "true" : "false"}>
          {text}
          {openMedia ? (
            <button
              type="button"
              data-testid="markdown-embedded-media-link"
              onClick={() => openMedia("evidence/clip.mp4")}
            >
              evidence/clip.mp4
            </button>
          ) : null}
        </div>
      );
    },
  };
});
vi.mock("@mobile/ui/transcript-tools/VideoPreview", () => ({
  default: ({ uri, mediaType }: { uri: string; mediaType: string }) => (
    <div data-testid="mock-video-player" data-uri={uri} data-media-type={mediaType}>
      Video player
    </div>
  ),
}));
vi.mock("@mobile/ui/transcript-tools/VideoThumbnail", () => ({
  default: ({ uri }: { uri: string }) => (
    <div data-testid="mock-video-thumbnail-frame" data-uri={uri} />
  ),
}));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, testID }: any) => (
    <button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
  Card: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
  EmptyState: ({ title, detail, busy }: any) => (
    <div data-busy={busy ? "true" : undefined}>
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
  Screen: ({ children }: any) => <div>{children}</div>,
  SectionTitle: ({ children }: { children: string }) => <h2>{children}</h2>,
  StatusDot: () => null,
}));
vi.mock("react-native", () => {
  const View = ({ children, testID, accessibilityRole }: any) => (
    <div data-testid={testID} role={accessibilityRole}>
      {children}
    </div>
  );
  const FlatList = ({
    data = [],
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListFooterComponent,
    testID,
  }: any) => (
    <div data-testid={testID}>
      {typeof ListHeaderComponent === "function" ? ListHeaderComponent() : ListHeaderComponent}
      {(data as any[]).map((item: any, index: number) => (
        <div key={keyExtractor ? keyExtractor(item, index) : String(index)}>
          {renderItem({ item, index })}
        </div>
      ))}
      {typeof ListFooterComponent === "function" ? ListFooterComponent() : ListFooterComponent}
    </div>
  );
  return {
    View,
    ScrollView: ({ children, testID, horizontal }: any) => <div data-testid={testID} data-horizontal={horizontal ? "true" : undefined}>{children}</div>,
    FlatList,
    ActivityIndicator: () => <span data-testid="spinner" />,
    RefreshControl: () => null,
    Image: ({ source, accessibilityLabel }: any) => (
      <img src={source?.uri ?? ""} alt={accessibilityLabel ?? ""} />
    ),
    Modal: ({ visible, children }: any) =>
      visible ? <div data-testid="modal-root">{children}</div> : null,
    Text: ({ children, testID }: any) => <span data-testid={testID}>{children}</span>,
    TextInput: ({ testID, accessibilityLabel, value, onChangeText, placeholder }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        value={value ?? ""}
        placeholder={placeholder}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
      />
    ),
    Pressable: ({ children, onPress, disabled, testID, accessibilityLabel, accessibilityState }: any) => (
      <button
        type="button"
        data-testid={testID}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        disabled={disabled}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    Switch: ({ testID, accessibilityLabel, value, disabled, onValueChange }: any) => (
      <input
        type="checkbox"
        role="switch"
        data-testid={testID}
        aria-label={accessibilityLabel}
        checked={Boolean(value)}
        disabled={Boolean(disabled)}
        onChange={(event) => onValueChange?.(event.currentTarget.checked)}
      />
    ),
    Share: { share: mocks.share },
    Platform: { OS: "ios", select: (obj: any) => obj.ios ?? obj.default },
    useColorScheme: () => "dark",
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
  };
});

import ArtifactsBrowserScreen from "../app/artifacts/[sessionId]";
import CustomizationsScreen from "../app/customizations";
import ConnectedMachineSettingsScreen from "../app/machine-settings";
import SettingsScreen from "../app/(tabs)/settings";
import { RunActionsSetupSheet } from "@mobile/components/host-admin/RunActionsSetupSheet";

const localArtifactsFixture: ArtifactSummary[] = [
  {
    id: "art-md",
    slug: "architecture-spec",
    title: "Architecture Spec",
    sessionId: "sess-1",
    kind: "markdown",
    contentType: "text/markdown",
    latestVersion: 3,
    updatedAt: new Date(Date.now() - 120_000).toISOString(),
    sourceTabId: "tab-main",
    sourceSeq: 42,
    sourceSender: "agent",
    versions: [
      {
        version: 3,
        filename: "architecture-spec.md",
        relativePath: "architecture-spec.md",
        sizeBytes: 14500,
        contentType: "text/markdown",
        createdAt: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        version: 2,
        filename: "architecture-spec.md",
        relativePath: "architecture-spec.md",
        sizeBytes: 11200,
        contentType: "text/markdown",
        createdAt: new Date(Date.now() - 3600_000).toISOString(),
      },
    ],
  },
  {
    id: "art-img",
    slug: "latency-flamegraph",
    title: "Latency Flamegraph",
    sessionId: "sess-1",
    kind: "image",
    contentType: "image/png",
    latestVersion: 2,
    updatedAt: new Date(Date.now() - 300_000).toISOString(),
    versions: [
      {
        version: 2,
        filename: "latency-flamegraph.png",
        relativePath: "latency-flamegraph.png",
        sizeBytes: 38400,
        contentType: "image/png",
        createdAt: new Date(Date.now() - 300_000).toISOString(),
      },
    ],
  },
  {
    id: "art-pdf",
    slug: "q4-security-audit",
    title: "Q4 Security Audit",
    sessionId: "sess-1",
    kind: "pdf",
    contentType: "application/pdf",
    latestVersion: 1,
    updatedAt: new Date(Date.now() - 600_000).toISOString(),
    versions: [
      {
        version: 1,
        filename: "q4-security-audit.pdf",
        relativePath: "q4-security-audit.pdf",
        sizeBytes: 1_400_000,
        contentType: "application/pdf",
        createdAt: new Date(Date.now() - 600_000).toISOString(),
      },
    ],
  },
  {
    id: "art-html",
    slug: "waveform-prototype",
    title: "Waveform Prototype",
    sessionId: "sess-1",
    kind: "html",
    contentType: "text/html",
    latestVersion: 4,
    updatedAt: new Date(Date.now() - 900_000).toISOString(),
    versions: [
      {
        version: 4,
        filename: "waveform-prototype.html",
        relativePath: "waveform-prototype.html",
        sizeBytes: 28000,
        contentType: "text/html",
        createdAt: new Date(Date.now() - 900_000).toISOString(),
      },
    ],
  },
];

const chatArtifactsFixture: ChatArtifactItem[] = [
  {
    id: "chat-media:tab-main:19:0",
    filename: "june-google-e2e-simulator.mp4",
    title: "june-google-e2e-simulator.mp4",
    kind: "video",
    contentType: "video/mp4",
    sizeBytes: 3_400_000,
    sender: "agent",
    tabId: "tab-main",
    tabTitle: "Main",
    seq: 19,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    snippet: "Recorded Google connection verification clip",
    previewPath: "chat-media:tab-main:19:0",
  },
  {
    id: "chat-media:tab-main:14:0",
    filename: "user-screenshot.png",
    title: "user-screenshot.png",
    kind: "image",
    contentType: "image/png",
    sizeBytes: 820_000,
    sender: "user",
    tabId: "tab-main",
    tabTitle: "Main",
    seq: 14,
    createdAt: new Date(Date.now() - 180_000).toISOString(),
    snippet: "Sending you both screenshots",
    previewPath: "chat-media:tab-main:14:0",
  },
  {
    id: "chat-media:tab-second:27:0",
    filename: "oauth-spec.pdf",
    title: "oauth-spec.pdf",
    kind: "pdf",
    contentType: "application/pdf",
    sizeBytes: 420_000,
    sender: "user",
    tabId: "tab-second",
    tabTitle: "Auth",
    seq: 27,
    createdAt: new Date(Date.now() - 240_000).toISOString(),
    snippet: "Please follow this spec",
    previewPath: "chat-media:tab-second:27:0",
  },
];

const teamArtifactsFixture: TeamArtifactSummary[] = [
  {
    id: "team-tpl-1",
    slug: "mobile-parity-audit",
    title: "Mobile Parity Audit Template",
    orgId: "org-1",
    kind: "markdown",
    contentType: "text/markdown",
    latestVersion: 4,
    isTemplate: true,
    authorName: "Paresh",
    updatedAt: new Date(Date.now() - 1800_000).toISOString(),
    versions: [
      {
        version: 4,
        sizeBytes: 4200,
        note: "Seeds a fresh worktree with theme tokens and verification checklists.",
        createdAt: new Date(Date.now() - 1800_000).toISOString(),
      },
    ],
  },
];

const customizationsFixture = (): CustomizationsListResult => ({
  skills: [
    {
      id: "skill-parity",
      name: "mobile-parity-review",
      description: "Checks theme parity and never leaks /Users/alice/secret.txt",
      source: "repo",
      sourceLabel: "Workspace skill",
      agents: ["claude", "codex"],
      enabled: true,
      hasExecutables: false,
      estimatedTokens: 1140,
      updatedAt: new Date().toISOString(),
    },
  ],
  plugins: [
    {
      id: "plug-devtools",
      name: "Chrome DevTools Bridge",
      source: "marketplace",
      enabled: true,
      description: "Browser inspection bridge",
      estimatedTokens: 2640,
    },
  ],
  mcpServers: [
    {
      id: "mcp-linear",
      name: "linear-mcp",
      transport: "http",
      targetDisplay: "mcp.linear.app",
      auth: "oauth",
      enabled: true,
      builtIn: false,
      sharedByOrg: "Procyonlabs",
      hasSecret: true,
      agents: { claudeCode: true, codex: true },
      health: "connected",
      toolCount: 24,
      estimatedTokens: 3420,
      lastCheckedAt: new Date(Date.now() - 15_000).toISOString(),
      error: null,
    },
    {
      id: "mcp-pg",
      name: "postgres-readonly",
      transport: "stdio",
      targetDisplay: "postgres-mcp (token sk-live-secret1234567890)",
      auth: "headers",
      enabled: true,
      builtIn: false,
      sharedByOrg: null,
      hasSecret: true,
      agents: { claudeCode: true, codex: false },
      health: "degraded",
      toolCount: 8,
      estimatedTokens: 1960,
      lastCheckedAt: new Date(Date.now() - 30_000).toISOString(),
      error: "Schema sync timed out at /Users/dev/.config/pg",
    },
    {
      id: "mcp-sentry",
      name: "sentry-errors",
      transport: "http",
      targetDisplay: "mcp.sentry.io",
      auth: "oauth",
      enabled: false,
      builtIn: false,
      sharedByOrg: null,
      hasSecret: false,
      agents: { claudeCode: true, codex: false },
      health: "disabled",
      toolCount: 0,
      estimatedTokens: 0,
      lastCheckedAt: null,
      error: null,
    },
  ],
  tokenBudget: {
    skillsTokens: 3200,
    pluginsTokens: 4100,
    mcpTokens: 7520,
    totalTokens: 14820,
    budgetLimitTokens: 32000,
  },
});

const macSettingsFixture = (overrides: Partial<MacSettings> = {}): MacSettings => ({
  nativeCodex: true,
  defaultAgent: "claude",
  defaultModel: "claude-opus-4-6",
  defaultEffort: "high",
  dataPrivacyMode: true,
  dataPrivacyManaged: false,
  ...overrides,
});

const accountsFixture = (): AccountsListResult => ({
  providers: [
    {
      provider: "claude",
      defaultAccountId: "acct-work",
      autoSwitch: {
        offered: true,
        enabled: true,
        threshold: 95,
        order: "mostRoom",
        notifySwitch: true,
        notifyNoneLeft: true,
      },
      accounts: [
        {
          id: "acct-work",
          provider: "claude",
          kind: "subscription",
          label: "Work · Anthropic Max",
          email: "work@procyonlabs.io",
          organization: "Procyonlabs",
          plan: "Max",
          isDefault: true,
          isLocal: true,
          missing: false,
          autoSwitchIncluded: true,
          rateLimitStatus: "ok",
          highestUsedPercent: 26,
          nextResetAt: Date.now() + 7_800_000,
        },
        {
          id: "acct-personal",
          provider: "claude",
          kind: "subscription",
          label: "Personal · Claude Pro",
          email: "personal@example.com",
          organization: null,
          plan: "Pro",
          isDefault: false,
          isLocal: true,
          missing: false,
          autoSwitchIncluded: true,
          rateLimitStatus: "ok",
          highestUsedPercent: 0,
          nextResetAt: null,
        },
      ],
    },
  ],
});

const devicesFixture = (): DevicesListResult => ({
  currentDeviceId: "dev-iphone",
  devices: [
    {
      id: "dev-iphone",
      name: "iPhone 16 Pro",
      platform: "ios",
      scope: "driver",
      provenance: "explicit",
      fingerprint: "fp-1",
      pairedAt: new Date(Date.now() - 86_400_000).toISOString(),
      lastSeenAt: new Date().toISOString(),
      lastSeenTransport: "direct",
      isCurrent: true,
    },
    {
      id: "dev-pixel",
      name: "Pixel 9 Pro",
      platform: "android",
      scope: "driver",
      provenance: "explicit",
      fingerprint: "fp-2",
      pairedAt: new Date(Date.now() - 172_800_000).toISOString(),
      lastSeenAt: new Date(Date.now() - 14_400_000).toISOString(),
      lastSeenTransport: "relay",
      isCurrent: false,
    },
  ],
});

const updaterFixture = (overrides: Partial<UpdaterStatusResult> = {}): UpdaterStatusResult => ({
  currentVersion: "0.42.0",
  channel: "stable",
  platform: "macos",
  supported: true,
  state: "ready",
  availableVersion: "0.43.0",
  updateId: "upd-0430",
  lastCheckedAt: new Date(Date.now() - 60_000).toISOString(),
  error: null,
  ...overrides,
});

const sessionOptionsFixture = (): NewSessionOptions => ({
  projects: [],
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      available: true,
      installHint: "",
      effort: true,
      permissionModes: true,
      models: [
        {
          id: "claude-opus-4-6",
          label: "Claude Opus 4.6",
          isDefault: true,
          efforts: ["low", "medium", "high"],
          defaultEffort: "high",
        },
        {
          id: "claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          isDefault: false,
          efforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ],
    },
    {
      id: "codex",
      name: "Codex",
      available: true,
      installHint: "",
      effort: true,
      permissionModes: true,
      models: [
        {
          id: "gpt-5.3-codex",
          label: "GPT-5.3 Codex",
          isDefault: true,
          efforts: ["low", "medium", "high"],
        },
      ],
    },
  ],
  modes: [],
  defaultMode: "auto",
  nativeCodex: true,
});

function makeHostApi(opts: {
  scope?: DeviceScope;
  macSettings?: MacSettings;
  truncatedHtml?: boolean;
  updater?: UpdaterStatusResult;
  chatItems?: ChatArtifactItem[];
  extraLocalArtifacts?: ArtifactSummary[];
} = {}) {
  const scope: DeviceScope = opts.scope ?? "driver";
  let currentSettings = opts.macSettings ?? macSettingsFixture();

  return {
    onSettingsChanged: () => () => {},
    onFeaturesChanged: () => () => {},
    features: vi.fn(async () => ({
      macSettings: 1,
      artifacts: 1,
      customizations: 1,
      hostAdmin: 1,
      transcriptTools: 1,
    })),
    deviceScope: vi.fn(async () => scope),
    canDrive: vi.fn(async () => scope === "driver"),
    hasTranscriptTools: vi.fn(async () => true),
    hasArtifacts: vi.fn(async () => true),
    hasCustomizations: vi.fn(async () => true),
    hasHostAdmin: vi.fn(async () => true),
    hasAutomations: vi.fn(async () => false),
    mediaPreviewThumbnail: vi.fn(async (_sessionId: string, path: string) => ({
      ok: true as const,
      path,
      mediaType: "image/jpeg",
      sizeBytes: 3_400_000,
      uri: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    })),
    mediaPreview: vi.fn<HostApi["mediaPreview"]>(async (_sessionId: string, path: string) => {
      if (path.endsWith(".mp4") || path === "chat-media:tab-main:19:0") {
        return {
          ok: true as const,
          path,
          mediaType: "video/mp4",
          sizeBytes: 3_400_000,
          data: "",
          uri: "file:///cache/june-google-e2e-simulator.mp4",
        };
      }
      if (path === "chat-media:tab-second:27:0") {
        return {
          ok: true as const,
          path,
          mediaType: "application/pdf",
          sizeBytes: 420_000,
          data: "",
          uri: "file:///cache/oauth-spec.pdf",
        };
      }
      return {
        ok: true as const,
        path,
        mediaType: "image/png",
        sizeBytes: 820_000,
        data: "iVBORw0K",
        uri: "file:///cache/user-screenshot.png",
      };
    }),
    artifactsList: vi.fn(async () => ({
      sessionId: "sess-1",
      artifacts: [...localArtifactsFixture, ...(opts.extraLocalArtifacts ?? [])],
      chatItems: opts.chatItems ?? [],
    })),
    artifactsGet: vi.fn(async ({ slug, version }: { sessionId: string; slug: string; version?: number }): Promise<ArtifactContent> => {
      if (slug === "large-demo-video") {
        return {
          sessionId: "sess-1",
          id: "art-video",
          slug,
          title: "Large Demo Video",
          version: version ?? 1,
          latestVersion: 1,
          kind: "video",
          contentType: "video/mp4",
          filename: "large-demo-video.mp4",
          relativePath: "large-demo-video.mp4",
          sizeBytes: 4_800_000,
          createdAt: new Date().toISOString(),
          truncated: false,
          inlineLimitBytes: 512_000,
          text: null,
          dataBase64: null,
          sandboxCsp: null,
          localUri: "file:///cache/large-demo-video.mp4",
        };
      }
      if (slug === "large-chunked-image") {
        return {
          sessionId: "sess-1",
          id: "art-big-img",
          slug,
          title: "Large Chunked Image",
          version: version ?? 1,
          latestVersion: 1,
          kind: "image",
          contentType: "image/png",
          filename: "large-chunked-image.png",
          relativePath: "large-chunked-image.png",
          sizeBytes: 2_100_000,
          createdAt: new Date().toISOString(),
          truncated: false,
          inlineLimitBytes: 512_000,
          text: null,
          dataBase64: null,
          sandboxCsp: null,
          localUri: "file:///cache/large-chunked-image.png",
        };
      }
      if (slug === "latency-flamegraph") {
        return {
          sessionId: "sess-1",
          id: "art-img",
          slug,
          title: "Latency Flamegraph",
          version: version ?? 2,
          latestVersion: 2,
          kind: "image",
          contentType: "image/png",
          filename: "latency-flamegraph.png",
          relativePath: "latency-flamegraph.png",
          sizeBytes: 38400,
          createdAt: new Date().toISOString(),
          truncated: false,
          inlineLimitBytes: 512_000,
          text: null,
          dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          sandboxCsp: null,
        };
      }
      if (slug === "q4-security-audit") {
        return {
          sessionId: "sess-1",
          id: "art-pdf",
          slug,
          title: "Q4 Security Audit",
          version: version ?? 1,
          latestVersion: 1,
          kind: "pdf",
          contentType: "application/pdf",
          filename: "q4-security-audit.pdf",
          relativePath: "q4-security-audit.pdf",
          sizeBytes: 1_400_000,
          createdAt: new Date().toISOString(),
          truncated: true,
          inlineLimitBytes: 512_000,
          text: null,
          dataBase64: null,
          sandboxCsp: null,
        };
      }
      if (slug === "waveform-prototype") {
        return {
          sessionId: "sess-1",
          id: "art-html",
          slug,
          title: "Waveform Prototype",
          version: version ?? 4,
          latestVersion: 4,
          kind: "html",
          contentType: "text/html",
          filename: "waveform-prototype.html",
          relativePath: "waveform-prototype.html",
          sizeBytes: 28000,
          createdAt: new Date().toISOString(),
          truncated: Boolean(opts.truncatedHtml),
          inlineLimitBytes: 256_000,
          text: opts.truncatedHtml ? null : "<html><body><h1>Waveform</h1></body></html>",
          dataBase64: null,
          sandboxCsp: "default-src 'none'; style-src 'unsafe-inline'",
        };
      }
      return {
        sessionId: "sess-1",
        id: "art-md",
        slug,
        title: "Architecture Spec",
        version: version ?? 3,
        latestVersion: 3,
        kind: "markdown",
        contentType: "text/markdown",
        filename: "architecture-spec.md",
        relativePath: "architecture-spec.md",
        sizeBytes: version === 2 ? 11200 : 14500,
        createdAt: new Date().toISOString(),
        truncated: false,
        inlineLimitBytes: 256_000,
        text: `# Voice Duplex Contract (v${version ?? 3})\n\nFrames stream over paired tunnel.`,
        dataBase64: null,
        sandboxCsp: null,
      };
    }),
    teamArtifactsList: vi.fn(async () => ({
      available: true,
      publishEnabled: true,
      orgId: "org-1",
      reason: null,
      artifacts: teamArtifactsFixture,
    })),
    teamArtifactsGet: vi.fn(async ({ artifactId, version }: { artifactId: string; version?: number }): Promise<TeamArtifactContent> => ({
      id: artifactId,
      slug: "mobile-parity-audit",
      title: "Mobile Parity Audit Template",
      orgId: "org-1",
      version: version ?? 4,
      latestVersion: 4,
      kind: "markdown",
      contentType: "text/markdown",
      isTemplate: true,
      sizeBytes: 4200,
      createdAt: new Date().toISOString(),
      note: "Seeds a fresh worktree with theme tokens and verification checklists.",
      truncated: false,
      inlineLimitBytes: 256_000,
      text: "## Checklist\n- Verify Dark & Light Den palettes",
      sandboxCsp: null,
    })),
    customizationsList: vi.fn(async () => customizationsFixture()),
    customizationsSetEnabled: vi.fn(async (params: { kind: "skill" | "plugin" | "mcp"; id: string; enabled: boolean }) => ({
      ok: true as const,
      value: { ...params, updated: true },
    })),
    mcpProbe: vi.fn(async ({ id }: { id?: string }) => ({
      ok: true as const,
      value: {
        checkedAt: new Date().toISOString(),
        source: "host",
        probeError: null,
        servers: [
          {
            id: id ?? "mcp-pg",
            name: id === "mcp-linear" ? "linear-mcp" : "postgres-readonly",
            health: "connected" as const,
            toolCount: 12,
            transport: "stdio" as const,
            builtIn: false,
            error: null,
          },
        ],
      },
    })),
    macSettings: vi.fn(async () => currentSettings),
    setNativeCodex: vi.fn(async (nativeCodex: boolean) => {
      currentSettings = { ...currentSettings, nativeCodex };
      return currentSettings;
    }),
    setMacSettings: vi.fn(async (patch: Partial<MacSettings>) => {
      currentSettings = { ...currentSettings, ...patch };
      return currentSettings;
    }),
    newSessionOptions: vi.fn(async () => sessionOptionsFixture()),
    accountsList: vi.fn(async () => accountsFixture()),
    accountsSetDefault: vi.fn(async ({ provider, accountId }: { provider: "claude" | "codex"; accountId: string | null }) => ({
      ok: true as const,
      value: { provider, defaultAccountId: accountId ?? "", projectId: null },
    })),
    accountsSetAutoSwitch: vi.fn(async ({ provider, enabled }: { provider: "claude" | "codex"; enabled: boolean }) => ({
      ok: true as const,
      value: {
        provider,
        autoSwitch: {
          offered: true,
          enabled,
          threshold: 95,
          order: "mostRoom" as const,
          notifySwitch: true,
          notifyNoneLeft: true,
        },
      },
    })),
    devicesList: vi.fn(async () => devicesFixture()),
    devicesRevoke: vi.fn(async ({ deviceId }: { deviceId: string }) => ({
      ok: true as const,
      value: { deviceId, revoked: true },
    })),
    updaterStatus: vi.fn(async () => opts.updater ?? updaterFixture()),
    updaterInstall: vi.fn(async () => ({
      ok: true as const,
      value: {
        started: true,
        state: "installing",
        availableVersion: "0.43.0",
        message: "Installing v0.43.0 and restarting host.",
      },
    })),
    actionsList: vi.fn(async (): Promise<ActionsListResult> => ({
      projectId: "proj-1",
      projectName: "terminalx",
      actions: [
        {
          id: "act-dev",
          name: "Mobile Dev Server (Expo)",
          icon: "radio",
          commandPreview: "pnpm --dir mobile start",
          runAfterSetup: false,
          concurrent: true,
          hidden: false,
        },
        {
          id: "act-test",
          name: "Typecheck & Unit Tests",
          icon: "check",
          commandPreview: "pnpm --dir mobile test",
          runAfterSetup: false,
          concurrent: false,
          hidden: false,
        },
      ],
    })),
    actionsStates: vi.fn(async (): Promise<{ sessionId: string; runs: ActionRunState[] }> => ({
      sessionId: "sess-1",
      runs: [
        {
          sessionId: "sess-1",
          actionId: "act-dev",
          name: "Mobile Dev Server (Expo)",
          runId: "run-1",
          state: "running",
          exitCode: null,
          started: new Date(Date.now() - 600_000).toISOString(),
          ended: null,
        },
      ],
    })),
    actionsRun: vi.fn(async ({ sessionId, actionId }: { sessionId: string; actionId: string; restart?: boolean }) => ({
      ok: true as const,
      value: {
        sessionId,
        started: true,
        run: {
          sessionId,
          actionId,
          name: actionId === "act-test" ? "Typecheck & Unit Tests" : "Mobile Dev Server (Expo)",
          runId: `run-new-${actionId}`,
          state: "running" as const,
          exitCode: null,
          started: new Date().toISOString(),
          ended: null,
        },
      },
    })),
    setupStatus: vi.fn(async (): Promise<SetupStatusResult> => ({
      sessionId: "sess-1",
      hasScript: true,
      scriptPreview: "./scripts/worktree-setup.sh",
      status: "failed",
      exitCode: 1,
      error: "pod install exited with code 1",
      hasPane: true,
      canRerun: true,
      logTail: "✗ CocoaPods 1.15 required (found 1.14.3)",
    })),
    setupRerun: vi.fn(async () => ({
      ok: true as const,
      value: {
        sessionId: "sess-1",
        hasScript: true,
        scriptPreview: "./scripts/worktree-setup.sh",
        status: "running" as const,
        exitCode: null,
        error: null,
        hasPane: true,
        canRerun: false,
        logTail: "Starting worktree setup…",
      },
    })),
  };
}

let container: HTMLDivElement;
let root: Root;

const render = (node: ReactNode) =>
  act(async () => {
    root.render(node);
  });

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.push.mockReset();
  mocks.replace.mockReset();
  mocks.back.mockReset();
  mocks.canGoBack.mockReset();
  mocks.canGoBack.mockReturnValue(true);
  mocks.copy.mockReset();
  mocks.share.mockReset();
  clearAllMessageJumps();
  mocks.params = { sessionId: "sess-1", title: "feat/voice-pipeline" };
  mocks.theme = {
    name: "Den",
    palette: themePalette("Den", "dark"),
    setName: vi.fn(),
  };
  mocks.notifications = { ...defaultSettings(), allow: true };

  const activeHost = {
    id: "host-studio",
    label: "Mac Studio",
    customName: "Mac Studio",
    hostName: "Mac Studio",
    publicKeyB64: "pk-1",
    endpoint: "ws://local",
    lastConnectedAt: 1,
    provenance: { kind: "explicit" },
  };
  mocks.app = {
    session: { user: { displayName: "Alex", email: "alex@example.com" } },
    hosts: [activeHost],
    accountHosts: [],
    accountMachinePrefs: {},
    activeHost,
    connectionStage: "connected",
    connectionAttempt: 0,
    logs: [],
    api: makeHostApi(),
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  mocks.nativeEnabled = false;
  mocks.nativeShare.mockClear();
  mocks.nativePreview.mockClear();
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("PRO-641 formatting, sanitization & Dark/Light theme helpers", () => {
  it("sanitizes raw host paths and credential tokens and resolves Dark/Light Den tones", () => {
    const cleaned = sanitizeDisplayText(
      "Failed reading /Users/alice/.env with key sk-abcdef1234567890 and C:\\Users\\bob\\creds",
    );
    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("sk-abcdef1234567890");
    expect(cleaned).not.toContain("C:\\Users\\bob");
    expect(cleaned).toContain("[host path]");
    expect(cleaned).toContain("[credential on host]");

    expect(mcpHealthMeta("connected", true).label).toBe("Healthy");
    expect(mcpHealthMeta("degraded", true).label).toBe("Degraded");
    expect(mcpHealthMeta("unknown", true).label).toBe("Offline");
    expect(mcpHealthMeta("connected", false).label).toBe("Offline");

    const darkTone = hostAdminTone(themePalette("Den", "dark"), "accent");
    const lightTone = hostAdminTone(themePalette("Den", "light"), "accent");
    expect(darkTone.fg).toBe("#ffffff");
    expect(lightTone.fg).toBe("#0a0a0a");
  });
});

describe("PRO-641 Artifacts Browser & Viewer (41.01)", () => {
  it("supports Local/Team switching, version switching, Markdown, Image zoom, PDF, CSP-locked HTML, and Team Template CTA", async () => {
    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-markdown-preview']")).not.toBeNull();
    });
    expect(container.textContent).toContain("v3 · Latest");
    expect(container.textContent).toContain("Voice Duplex Contract (v3)");

    // Switch artifact version to v2
    await act(async () => {
      (container.querySelector("[data-testid='artifact-version-button']") as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector("[data-testid='artifact-version-option-2']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.artifactsGet).toHaveBeenCalledWith({
        sessionId: "sess-1",
        slug: "architecture-spec",
        version: 2,
      }, expect.objectContaining({ onStream: expect.any(Function), signal: expect.any(AbortSignal) }));
    });

    // Image preview & fullscreen zoom modal
    await act(async () => {
      (container.querySelector("[data-testid='local-artifact-row-latency-flamegraph']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-image-preview']")).not.toBeNull();
    });
    await act(async () => {
      (container.querySelector("[data-testid='artifact-image-open-fullscreen']") as HTMLButtonElement).click();
    });
    const fullscreen = container.querySelector("[data-testid='artifact-fullscreen-modal']")!;
    expect(fullscreen).not.toBeNull();
    expect(fullscreen.querySelector("[data-horizontal] img")).toBeNull();
    // Zoomed, the picture is wider than the screen: its sides are reached by scrolling, on every system.
    await act(async () => {
      (container.querySelector("[data-testid='artifact-fullscreen-zoom-toggle']") as HTMLButtonElement).click();
    });
    expect(fullscreen.querySelector("[data-horizontal] img")).not.toBeNull();
    await act(async () => {
      (container.querySelector("[data-testid='artifact-fullscreen-close']") as HTMLButtonElement).click();
    });

    // PDF preview metadata
    await act(async () => {
      (container.querySelector("[data-testid='local-artifact-row-q4-security-audit']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-pdf-preview']")).not.toBeNull();
    });
    expect(container.textContent).toContain("q4-security-audit.pdf");

    // HTML preview strictly obeys buildHtmlArtifactSandboxGuard (CSP locked, never injected)
    await act(async () => {
      (container.querySelector("[data-testid='local-artifact-row-waveform-prototype']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-html-sandbox']")).not.toBeNull();
    });
    expect(container.textContent).toContain("Shown closed: it cannot reach your computer");
    expect(container.textContent).toContain("default-src 'none'");
    expect(container.querySelector("iframe")).toBeNull();

    // Switch to Team tab and start session from Team Template
    await act(async () => {
      (container.querySelector("[data-testid='artifacts-scope-team']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='team-artifact-row-team-tpl-1']")).not.toBeNull();
    });
    await act(async () => {
      (container.querySelector("[data-testid='start-session-from-template-button']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.push).toHaveBeenCalledWith(
        expect.objectContaining({
          pathname: "/session/new",
          params: expect.objectContaining({
            templateId: "team-tpl-1",
            templateTitle: "Mobile Parity Audit Template",
          }),
        }),
      );
    });
  });

  it("blocks truncated HTML artifacts cleanly via buildHtmlArtifactSandboxGuard", async () => {
    mocks.app.api = makeHostApi({ truncatedHtml: true });
    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='local-artifact-row-waveform-prototype']")).not.toBeNull();
    });
    await act(async () => {
      (container.querySelector("[data-testid='local-artifact-row-waveform-prototype']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-html-blocked']")).not.toBeNull();
    });
    expect(container.textContent).toContain("exceeds the mobile inline preview limit");
  });

  it("shows user & agent media/videos/documents with thumbnails, filter pills, MediaPreviewProvider streaming, and Go to message jump", async () => {
    mocks.app.api = makeHostApi({ chatItems: chatArtifactsFixture });
    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifacts-chat-items-section']")).not.toBeNull();
    });

    // MediaPreviewProvider wraps the Artifacts screen so Markdown embedded links receive MediaLinkContext
    const mdNode = container.querySelector("[data-testid='native-markdown']");
    expect(mdNode?.getAttribute("data-has-media-provider")).toBe("true");
    expect(MediaLinkContext).toBeDefined();

    // Conversation media items from both user & agent render with thumbnails
    expect(container.textContent).toContain("june-google-e2e-simulator.mp4");
    expect(container.textContent).toContain("user-screenshot.png");
    expect(container.textContent).toContain("oauth-spec.pdf");
    expect(container.textContent).toContain("You");
    expect(container.textContent).toContain("Agent");
    expect(container.querySelectorAll("[data-testid='artifact-video-thumbnail']").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("[data-testid='artifact-image-thumbnail']").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("[data-testid='artifact-doc-thumbnail']").length).toBeGreaterThan(0);

    // Real image thumbnail and lightweight host video poster thumbnail load via mediaPreview loader
    await waitFor(() => {
      const imgs = Array.from(container.querySelectorAll("img")).map((el) => el.getAttribute("src"));
      expect(imgs).toContain("file:///cache/user-screenshot.png");
      expect(imgs).toContain("data:image/jpeg;base64,/9j/4AAQSkZJRg==");
    });

    // Category filter pills filter Media / Docs / Published / All
    await act(async () => {
      (container.querySelector("[data-testid='artifacts-filter-media']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-main:19:0']")).not.toBeNull();
    expect(container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-second:27:0']")).toBeNull();
    expect(container.querySelector("[data-testid='local-artifact-row-architecture-spec']")).toBeNull();

    await act(async () => {
      (container.querySelector("[data-testid='artifacts-filter-docs']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-second:27:0']")).not.toBeNull();
    expect(container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-main:19:0']")).toBeNull();

    await act(async () => {
      (container.querySelector("[data-testid='artifacts-filter-published']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='artifacts-chat-items-section']")).toBeNull();
    expect(container.querySelector("[data-testid='local-artifact-row-architecture-spec']")).not.toBeNull();

    // Reset to All and preview a chat video item inline with Go to message in preview card
    await act(async () => {
      (container.querySelector("[data-testid='artifacts-filter-all']") as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-main:19:0']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-video-preview']")).not.toBeNull();
      expect(container.querySelector("[data-testid='mock-video-player']")?.getAttribute("data-uri")).toBe(
        "file:///cache/june-google-e2e-simulator.mp4",
      );
    });
    expect(container.textContent).toContain("From agent");
    expect(container.textContent).toContain("Recorded Google connection verification clip");

    // Tap "Go to message" in preview card -> sets message-jump store and navigates back
    await act(async () => {
      (container.querySelector("[data-testid='artifact-go-to-message']") as HTMLButtonElement).click();
    });
    expect(peekMessageJump("sess-1")).toMatchObject({
      sessionId: "sess-1",
      tabId: "tab-main",
      seq: 19,
      label: "june-google-e2e-simulator.mp4",
    });
    expect(mocks.back).toHaveBeenCalledTimes(1);

    // Tap "Go to message" directly on a user-sent document row when router cannot go back -> uses router.replace
    mocks.canGoBack.mockReturnValue(false);
    await act(async () => {
      (container.querySelector("[data-testid='chat-artifact-go-to-message-chat-media:tab-second:27:0']") as HTMLButtonElement).click();
    });
    expect(peekMessageJump("sess-1")).toMatchObject({
      sessionId: "sess-1",
      tabId: "tab-second",
      seq: 27,
      label: "oauth-spec.pdf",
    });
    expect(mocks.replace).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: { sessionId: "sess-1", hostId: "host-studio", tabId: "tab-second" },
    });
  });

  it("renders large chunked video & image artifacts via localUri without 512 KiB truncation and respects slug param", async () => {
    mocks.params = { sessionId: "sess-1", title: "feat/voice-pipeline", slug: "large-demo-video" };
    mocks.app.api = makeHostApi({
      extraLocalArtifacts: [
        {
          id: "art-video",
          slug: "large-demo-video",
          title: "Large Demo Video",
          sessionId: "sess-1",
          kind: "video",
          contentType: "video/mp4",
          latestVersion: 1,
          updatedAt: new Date().toISOString(),
          sourceTabId: "tab-main",
          sourceSeq: 88,
          sourceSender: "agent",
          versions: [
            {
              version: 1,
              filename: "large-demo-video.mp4",
              relativePath: "large-demo-video.mp4",
              sizeBytes: 4_800_000,
              contentType: "video/mp4",
              createdAt: new Date().toISOString(),
            },
          ],
        },
        {
          id: "art-big-img",
          slug: "large-chunked-image",
          title: "Large Chunked Image",
          sessionId: "sess-1",
          kind: "image",
          contentType: "image/png",
          latestVersion: 1,
          updatedAt: new Date().toISOString(),
          versions: [
            {
              version: 1,
              filename: "large-chunked-image.png",
              relativePath: "large-chunked-image.png",
              sizeBytes: 2_100_000,
              contentType: "image/png",
              createdAt: new Date().toISOString(),
            },
          ],
        },
      ],
    });

    await render(<ArtifactsBrowserScreen />);

    // Auto-selects the slug param and renders the large video via localUri
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-video-preview']")).not.toBeNull();
      expect(container.querySelector("[data-testid='mock-video-player']")?.getAttribute("data-uri")).toBe(
        "file:///cache/large-demo-video.mp4",
      );
    });

    // Selecting a 2.1 MB chunked image artifact renders it via localUri without hitting truncation
    await act(async () => {
      (container.querySelector("[data-testid='local-artifact-row-large-chunked-image']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-image-preview']")).not.toBeNull();
    });
    expect(container.querySelector("[data-testid='artifact-image-unavailable']")).toBeNull();
    const previewImg = container.querySelector("[data-testid='artifact-image-preview'] img");
    expect(previewImg?.getAttribute("src")).toBe("file:///cache/large-chunked-image.png");
  });

  it("extracts fallback chatItems from tailed transcript events when an older host omits chatItems", async () => {
    mocks.params = { sessionId: "sess-1", tabId: "tab-legacy", title: "Older Host Session" };
    const api = makeHostApi();
    (api as any).artifactsList = vi.fn(async () => ({
      sessionId: "sess-1",
      artifacts: [],
    }));
    (api as any).tail = vi.fn(async () => ({
      events: [
        {
          id: "ev-legacy-1",
          sessionId: "sess-1",
          tabId: "tab-legacy",
          harness: "claude",
          seq: 33,
          ts: new Date().toISOString(),
          payload: {
            type: "assistant_text",
            text: "Saved video evidence at out/june-google-e2e-simulator.mp4",
          },
        },
      ],
      hasMore: false,
    }));
    mocks.app.api = api;

    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifacts-chat-items-section']")).not.toBeNull();
    });
    expect(container.textContent).toContain("june-google-e2e-simulator.mp4");
    expect(container.querySelector("[data-testid='artifact-video-thumbnail']")).not.toBeNull();

    await act(async () => {
      (container.querySelector("[data-testid='chat-artifact-go-to-message-fallback-chat:tab-legacy:33:0']") as HTMLButtonElement).click();
    });
    expect(peekMessageJump("sess-1")).toMatchObject({
      sessionId: "sess-1",
      tabId: "tab-legacy",
      seq: 33,
      label: "june-google-e2e-simulator.mp4",
    });
  });

  it("never downloads full videos on mount when listing 80+ videos and caps thumbnail concurrency to <= 2", async () => {
    const manyVideos: ChatArtifactItem[] = Array.from({ length: 80 }, (_, idx) => ({
      id: `chat-media:tab-main:${idx + 1}:0`,
      filename: `scenario-${idx + 1}.mp4`,
      title: `scenario-${idx + 1}.mp4`,
      kind: "video" as const,
      contentType: "video/mp4",
      sizeBytes: 85_000_000,
      sender: "agent" as const,
      tabId: "tab-main",
      tabTitle: "Main",
      seq: idx + 1,
      createdAt: new Date(Date.now() - idx * 1000).toISOString(),
      snippet: "Recorded demo scenario",
      previewPath: `chat-media:tab-main:${idx + 1}:0`,
    }));

    let inFlightThumbs = 0;
    let peakThumbs = 0;
    const api = makeHostApi({ chatItems: manyVideos });
    api.artifactsList = vi.fn(async () => ({
      sessionId: "sess-1",
      artifacts: [],
      chatItems: manyVideos,
    }));
    api.mediaPreviewThumbnail = vi.fn(async (_sessionId: string, path: string) => {
      inFlightThumbs += 1;
      peakThumbs = Math.max(peakThumbs, inFlightThumbs);
      await new Promise((r) => setTimeout(r, 2));
      inFlightThumbs -= 1;
      return {
        ok: true as const,
        path,
        mediaType: "image/jpeg",
        sizeBytes: 85_000_000,
        uri: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      };
    });
    mocks.app.api = api;

    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifacts-chat-items-section']")).not.toBeNull();
    });
    // Wait a tick for thumbnail queue to run.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Zero full video downloads must occur on mount!
    expect(api.mediaPreview).not.toHaveBeenCalled();
    // Thumbnail concurrency must stay strictly bounded (<= 2), never flooding the 64-request host queue.
    expect(peakThumbs).toBeLessThanOrEqual(2);
    expect(peakThumbs).toBeGreaterThanOrEqual(1);

    // Explicitly tapping a video row downloads ONLY that video and renders the player.
    await act(async () => {
      (container.querySelector("[data-testid='chat-artifact-row-chat-media:tab-main:5:0']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(api.mediaPreview).toHaveBeenCalledTimes(1);
      expect(container.querySelector("[data-testid='artifact-video-preview']")).not.toBeNull();
    });
  });

  it("never shows 'This document is empty.' when a markdown preview fails to load or disconnects", async () => {
    const docItem: ChatArtifactItem = {
      id: "chat-media:tab-main:9:0",
      filename: "SUMMARY-REPORT.md",
      title: "SUMMARY-REPORT.md",
      kind: "markdown",
      contentType: "text/markdown",
      sizeBytes: 19_400,
      sender: "agent",
      tabId: "tab-main",
      tabTitle: "Main",
      seq: 9,
      createdAt: new Date().toISOString(),
      snippet: "All 16 scenarios tested",
      previewPath: "chat-media:tab-main:9:0",
    };
    const api = makeHostApi({ chatItems: [docItem] });
    api.artifactsList = vi.fn(async () => ({
      sessionId: "sess-1",
      artifacts: [],
      chatItems: [docItem],
    }));
    (api as any).mediaPreview = vi.fn(async () => ({
      ok: false as const,
      message: "Connection dropped while loading file.",
      code: "disconnected",
    }));
    mocks.app.api = api;

    await render(<ArtifactsBrowserScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='artifact-preview-error']")).not.toBeNull();
    });
    expect(container.textContent).not.toContain("This document is empty.");
    expect(container.textContent).toContain("Could not load preview");
    expect(container.querySelector("[data-testid='artifact-preview-retry']")).not.toBeNull();
  });
});

describe("PRO-641 Customizations — Skills, Plugins & MCP servers (41.02)", () => {
  it("renders token budget, health badges, strips secrets/paths, and supports Driver Re-probe & toggles", async () => {
    await render(<CustomizationsScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='customizations-token-budget']")).not.toBeNull();
    });

    const text = container.textContent!;
    expect(text).toContain("14,820");
    expect(text).toContain("46%");
    expect(text).toContain("Healthy");
    expect(text).toContain("Degraded");
    expect(text).toContain("Offline");

    // Secrets & raw host paths must NEVER be displayed
    expect(text).not.toContain("sk-live-secret1234567890");
    expect(text).not.toContain("/Users/alice/secret.txt");
    expect(text).not.toContain("/Users/dev/.config/pg");

    // Driver Re-probe on degraded MCP server
    await act(async () => {
      (container.querySelector("[data-testid='mcp-reprobe-mcp-pg']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.mcpProbe).toHaveBeenCalledWith({
        sessionId: "sess-1",
        id: "mcp-pg",
        forceRefresh: true,
      });
    });

    // Driver enable/disable switches
    await act(async () => {
      (container.querySelector("[data-testid='skill-toggle-skill-parity']") as HTMLInputElement).click();
    });
    expect(mocks.app.api.customizationsSetEnabled).toHaveBeenCalledWith({
      kind: "skill",
      id: "skill-parity",
      enabled: false,
    });

    // Filter chips work
    await act(async () => {
      (container.querySelector("[data-testid='customizations-filter-plugins']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='customizations-plugins-section']")).not.toBeNull();
    expect(container.querySelector("[data-testid='customizations-mcp-section']")).toBeNull();
  });

  it("disables Re-probe and toggles for Viewer scope", async () => {
    mocks.app.api = makeHostApi({ scope: "viewer" });
    await render(<CustomizationsScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='customizations-reprobe-all']")).not.toBeNull();
    });
    expect(
      (container.querySelector("[data-testid='customizations-reprobe-all']") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (container.querySelector("[data-testid='mcp-toggle-mcp-linear']") as HTMLInputElement).disabled,
    ).toBe(true);
  });
});

describe("PRO-641 Connected machine Settings (41.03a)", () => {
  it("edits defaults, privacy, accounts, revokes other paired device (never self), confirms host update, and links to Customizations", async () => {
    mocks.theme.palette = themePalette("Den", "light");
    await render(<ConnectedMachineSettingsScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='machine-defaults-section']")).not.toBeNull();
    });

    // Default Effort picker -> Low
    await act(async () => {
      (container.querySelector("[data-testid='machine-effort-low']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.setMacSettings).toHaveBeenCalledWith({ defaultEffort: "low" });

    // Local Agent Accounts: Make default + Auto-Switch toggle
    await act(async () => {
      (container.querySelector("[data-testid='account-row-acct-personal']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.accountsSetDefault).toHaveBeenCalledWith({
      provider: "claude",
      accountId: "acct-personal",
    });

    await act(async () => {
      (container.querySelector("[data-testid='account-autoswitch-claude']") as HTMLInputElement).click();
    });
    expect(mocks.app.api.accountsSetAutoSwitch).toHaveBeenCalledWith({
      provider: "claude",
      enabled: false,
    });

    // Data privacy mode toggle (unmanaged -> editable)
    await act(async () => {
      (container.querySelector("[data-testid='machine-data-privacy-switch']") as HTMLInputElement).click();
    });
    expect(mocks.app.api.setMacSettings).toHaveBeenCalledWith({ dataPrivacyMode: false });

    // Customizations link
    await act(async () => {
      (container.querySelector("[data-testid='machine-open-customizations-row']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/customizations");

    // Paired Devices: current phone has 'This phone' badge and NO revoke button
    expect(container.querySelector("[data-testid='device-current-badge-dev-iphone']")).not.toBeNull();
    expect(container.querySelector("[data-testid='device-revoke-button-dev-iphone']")).toBeNull();

    // Revoke other paired device with confirmation
    await act(async () => {
      (container.querySelector("[data-testid='device-revoke-button-dev-pixel']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='device-revoke-confirm-dev-pixel']")).not.toBeNull();
    expect(mocks.app.api.devicesRevoke).not.toHaveBeenCalled();

    await act(async () => {
      (container.querySelector("[data-testid='device-revoke-submit-dev-pixel']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.devicesRevoke).toHaveBeenCalledWith({ deviceId: "dev-pixel" });
    });

    // Host App Update install requires confirmation
    await act(async () => {
      (container.querySelector("[data-testid='updater-install-button']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='updater-install-confirm']")).not.toBeNull();
    expect(mocks.app.api.updaterInstall).not.toHaveBeenCalled();

    await act(async () => {
      (container.querySelector("[data-testid='updater-install-submit']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.updaterInstall).toHaveBeenCalledWith({
        updateId: "upd-0430",
        channel: "stable",
      });
    });
  });

  it("respects dataPrivacyManaged read-only state on Data privacy mode toggle", async () => {
    mocks.app.api = makeHostApi({
      macSettings: macSettingsFixture({ dataPrivacyMode: true, dataPrivacyManaged: true }),
    });
    await render(<ConnectedMachineSettingsScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='data-privacy-managed-badge']")).not.toBeNull();
    });
    const privacySwitch = container.querySelector(
      "[data-testid='machine-data-privacy-switch']",
    ) as HTMLInputElement;
    expect(privacySwitch.disabled).toBe(true);
  });
});

describe("PRO-641 RunActionsSetupSheet (41.03b)", () => {
  it("shows running action, triggers Driver action, reruns setup script, and triggers Ask agent to fix", async () => {
    const api = makeHostApi();
    const onSendToAgent = vi.fn();
    const onClose = vi.fn();

    await render(
      <RunActionsSetupSheet
        visible
        hostApi={api}
        sessionId="sess-1"
        deviceScope="driver"
        onSendToAgent={onSendToAgent}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("[data-testid='run-action-row-act-dev']")).not.toBeNull();
    });
    expect(container.textContent).toContain("1 running");
    expect(container.textContent).toContain("Exit 1");
    expect(container.textContent).toContain("CocoaPods 1.15 required");

    // Run non-running action
    await act(async () => {
      (container.querySelector("[data-testid='run-action-trigger-act-test']") as HTMLButtonElement).click();
    });
    expect(api.actionsRun).toHaveBeenCalledWith({
      sessionId: "sess-1",
      actionId: "act-test",
    });

    // Ask agent to fix failed setup script
    await act(async () => {
      (container.querySelector("[data-testid='setup-ask-agent-fix-button']") as HTMLButtonElement).click();
    });
    expect(onSendToAgent).toHaveBeenCalledWith(expect.stringContaining("Exit code: 1"));
    expect(onSendToAgent).toHaveBeenCalledWith(expect.stringContaining("CocoaPods 1.15 required"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Rerun setup script
    await act(async () => {
      (container.querySelector("[data-testid='setup-rerun-button']") as HTMLButtonElement).click();
    });
    expect(api.setupRerun).toHaveBeenCalledWith({ sessionId: "sess-1" });
  });

  it("disables Run, Rerun, and Ask agent to fix for view-only scope", async () => {
    const api = makeHostApi({ scope: "viewer" });
    await render(
      <RunActionsSetupSheet
        visible
        hostApi={api}
        sessionId="sess-1"
        deviceScope="viewer"
        onSendToAgent={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("[data-testid='run-action-trigger-act-test']")).not.toBeNull();
    });
    expect(
      (container.querySelector("[data-testid='run-action-trigger-act-test']") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (container.querySelector("[data-testid='setup-rerun-button']") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (container.querySelector("[data-testid='setup-ask-agent-fix-button']") as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("PRO-641 Settings tab drill-down rows", () => {
  it("routes to Connected machine, Customizations, and Stats & Usage while preserving Native Codex", async () => {
    await render(<SettingsScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='settings-machine-settings-row']")).not.toBeNull();
    });
    expect(container.textContent).toContain("Native Codex");

    await act(async () => {
      (container.querySelector("[data-testid='settings-machine-settings-row']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/machine-settings");

    await act(async () => {
      (container.querySelector("[data-testid='settings-customizations-row']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/customizations");

    await act(async () => {
      (container.querySelector("[data-testid='settings-stats-row']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/stats");
  });
});

describe("PRO-641 chunked file:// chat document preview in Artifacts", () => {
  it("reads UTF-8 text from file:// cache URIs for multi-chunk Markdown chat documents", async () => {
    vi.doMock("expo-file-system", () => ({
      Paths: { cache: "file:///cache" },
      File: class MockDocFile {
        uri: string;
        constructor(uri: string) {
          this.uri = uri;
        }
        async text() {
          return "# Multi-chunk Report\n\nLoaded cleanly from local cache file.";
        }
      },
    }));

    try {
      const api = makeHostApi({
        chatItems: [
          {
            id: "chat-media:tab-1:12:0",
            filename: "large-report.md",
            title: "large-report.md",
            kind: "markdown",
            contentType: "text/markdown",
            sizeBytes: 620_000,
            sender: "agent",
            tabId: "tab-1",
            tabTitle: "Main",
            seq: 12,
            createdAt: new Date().toISOString(),
            snippet: "Full multi-chunk report",
            previewPath: "chat-media:tab-1:12:0",
          },
        ],
      });
      api.artifactsList = vi.fn(async () => ({
        sessionId: "sess-1",
        artifacts: [],
        chatItems: [
          {
            id: "chat-media:tab-1:12:0",
            filename: "large-report.md",
            title: "large-report.md",
            kind: "markdown",
            contentType: "text/markdown",
            sizeBytes: 620_000,
            sender: "agent",
            tabId: "tab-1",
            tabTitle: "Main",
            seq: 12,
            createdAt: new Date().toISOString(),
            snippet: "Full multi-chunk report",
            previewPath: "chat-media:tab-1:12:0",
          },
        ],
      }));
      api.mediaPreview = vi.fn(async () => ({
        ok: true as const,
        path: "chat-media:tab-1:12:0",
        mediaType: "text/markdown",
        sizeBytes: 620_000,
        data: "",
        uri: "file:///cache/large-report.md",
      }));
      mocks.app = {
        ...mocks.app,
        api,
      };
      mocks.params = { sessionId: "sess-1", hostId: "host-1", tabId: "tab-1" };

      await render(<ArtifactsBrowserScreen />);

      await waitFor(() => {
        expect(container.textContent).toContain("Multi-chunk Report");
        expect(container.textContent).toContain("Loaded cleanly from local cache file.");
      });
    } finally {
      vi.doUnmock("expo-file-system");
    }
  });
});

describe("Native artifact media actions", () => {
  it("selects the first PDF without launching a viewer until Open preview is pressed", async () => {
    mocks.nativeEnabled = true;
    const api = makeHostApi();
    const get = api.artifactsGet;
    api.artifactsGet = vi.fn(async (params) => ({ ...await get(params), localUri: "file:///cache/report.pdf", truncated: false }));
    api.artifactsList = vi.fn(async () => ({ sessionId: "sess-1", artifacts: localArtifactsFixture.filter((item) => item.kind === "pdf"), chatItems: [] }));
    mocks.app.api = api;
    await render(<ArtifactsBrowserScreen />);
    await waitFor(() => expect(container.querySelector('[aria-label="Open q4-security-audit.pdf"]')).not.toBeNull());
    expect(mocks.nativePreview).not.toHaveBeenCalled();
    await act(async () => (container.querySelector('[aria-label="Open q4-security-audit.pdf"]') as HTMLElement).click());
    expect(mocks.nativePreview).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
  });

  it("does not automatically retry a failed initial artifact selection", async () => {
    const api = makeHostApi();
    api.artifactsGet = vi.fn(async () => { throw new Error("Disconnected"); });
    mocks.app.api = api;
    await render(<ArtifactsBrowserScreen />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(api.artifactsGet).toHaveBeenCalledTimes(1);
  });

  it("does not auto-download extension-only chat audio and cancels it when another item is selected", async () => {
    const items = extractChatArtifactsFromEvents([{ id: "audio", sessionId: "sess-1", tabId: "main", seq: 1, harness: "codex", ts: "",
      payload: { type: "assistant_text", text: "[Song](out/song.mp3) [Other](out/other.m4a)" } }] as AgentEvent[], "main");
    const api = makeHostApi({ chatItems: items });
    api.artifactsList = vi.fn(async () => ({ sessionId: "sess-1", artifacts: [], chatItems: items }));
    const releases: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    const close = vi.fn(async () => {});
    api.mediaPreview = vi.fn<HostApi["mediaPreview"]>(async (_sessionId, path, options) => {
      signals.push(options!.signal!);
      const done = new Promise<void>((resolve) => { releases.push(resolve); });
      const mediaType = path.endsWith("mp3") ? "audio/mpeg" : "audio/mp4";
      const stream = { uri: `http://127.0.0.1:1234/${signals.length}`, fileUri: `file:///cache/${signals.length}.mp3`, done, close };
      options!.onStream!({ path, mediaType, sizeBytes: 600_000, uri: stream.uri, stream });
      await done;
      return { ok: true, path, mediaType, sizeBytes: 600_000, uri: stream.fileUri, stream, data: "" };
    });
    mocks.app.api = api;
    await render(<ArtifactsBrowserScreen />);
    await waitFor(() => expect(container.querySelector(`[data-testid='chat-artifact-row-${items[0]!.id}']`)).not.toBeNull());
    expect(api.mediaPreview).not.toHaveBeenCalled();
    await act(async () => (container.querySelector(`[data-testid='chat-artifact-row-${items[0]!.id}']`) as HTMLElement).click());
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    await act(async () => (container.querySelector(`[data-testid='chat-artifact-row-${items[1]!.id}']`) as HTMLElement).click());
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(close).toHaveBeenCalled();
    await act(async () => { for (const release of releases) release(); });
    expect(container.querySelector("[data-testid='mock-video-player']")?.getAttribute("data-uri")).toBe("file:///cache/2.mp3");
  });

  it.each([["video", "complete"], ["video", "cancel"], ["audio", "complete"]])("keeps chat %s streaming progress and supports %s safely", async (kind, outcome) => {
    mocks.nativeEnabled = true;
    const mediaType = kind === "audio" ? "Audio/MPEG; codecs=mp3" : "video/mp4";
    const name = kind === "audio" ? "clip.mp3" : "clip.mp4";
    const item: ChatArtifactItem = { id: "chat-media:main:1:0", filename: name, title: name, kind: kind === "audio" ? "document" : "video", contentType: mediaType, sizeBytes: 600_000,
      sender: "agent", tabId: "main", seq: 1, createdAt: "", snippet: "", previewPath: "chat-media:main:1:0" };
    const api = makeHostApi({ chatItems: [item] });
    api.artifactsList = vi.fn(async () => ({ sessionId: "sess-1", artifacts: [], chatItems: [item] }));
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    const stream = { uri: "http://127.0.0.1:1234/clip", fileUri: `file:///cache/${name}`, done, close: vi.fn(async () => {}) };
    let signal!: AbortSignal;
    api.mediaPreview = vi.fn<HostApi["mediaPreview"]>(async (_sessionId: string, path: string, options) => {
      signal = options!.signal!;
      options!.onStream!({ path, mediaType, sizeBytes: 600_000, uri: stream.uri, stream });
      options!.onProgress!(262_144, 600_000);
      await done;
      return { ok: true as const, path, mediaType, sizeBytes: 600_000, uri: stream.fileUri, stream, data: "" };
    });
    mocks.app.api = api;
    await render(<ArtifactsBrowserScreen />);
    await waitFor(() => expect(container.querySelector(`[data-testid='chat-artifact-row-${item.id}']`)).not.toBeNull());
    await act(async () => (container.querySelector(`[data-testid='chat-artifact-row-${item.id}']`) as HTMLElement).click());
    await waitFor(() => expect(container.querySelector("[data-testid='artifact-preview-cancel-load']")).not.toBeNull());
    expect(container.querySelector("[data-testid='mock-video-player']")?.getAttribute("data-uri")).toBe(stream.uri);
    expect(container.textContent).toContain("Downloading 256 KB");
    await act(async () => (container.querySelector("[data-testid='artifact-share-button']") as HTMLElement).click());
    expect(mocks.nativeShare).not.toHaveBeenCalled();
    if (outcome === "cancel") {
      await act(async () => (container.querySelector("[data-testid='artifact-preview-cancel-load']") as HTMLElement).click());
      expect(signal.aborted).toBe(true);
      await act(async () => { release(); await done; });
      expect(container.querySelector("[data-testid='mock-video-player']")).toBeNull();
      expect(stream.close).toHaveBeenCalled();
    } else {
      await act(async () => { release(); await done; });
      await waitFor(() => expect(container.querySelector("[data-testid='artifact-preview-cancel-load']")).toBeNull());
      await act(async () => (container.querySelector("[data-testid='artifact-share-button']") as HTMLElement).click());
      expect(mocks.nativeShare).toHaveBeenCalledWith(stream.fileUri, mediaType);
    }
  });
});
