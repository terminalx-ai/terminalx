// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DeviceScope,
  Issue,
  IssueComment,
  IssueDetails,
  NewSessionOptions,
  SanitizedPipeline,
  WorkClaim,
} from "@mobile/data/host-api";
import { themePalette } from "@mobile/ui/theme";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  app: {} as any,
  theme: { name: "Den" as const, palette: {} as any },
  params: {} as Record<string, string | undefined>,
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  setParams: vi.fn(),
  alert: vi.fn(),
  openURL: vi.fn(async (..._args: unknown[]) => undefined),
  copyString: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/ui/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mobile/ui/theme")>();
  return {
    ...actual,
    useTheme: () => ({ palette: mocks.theme.palette, name: mocks.theme.name, setName: vi.fn() }),
  };
});
vi.mock("expo-router", () => ({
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
    setParams: mocks.setParams,
  }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: (...args: unknown[]) => mocks.copyString(...args),
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: vi.fn(async () => undefined),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-pro636" }));
vi.mock("../modules/paste-image", () => ({
  addPasteImageListener: () => () => undefined,
}));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: {
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    requestPermissionsAsync: async () => ({ granted: false }),
    isRecognitionAvailable: () => false,
  },
  useSpeechRecognitionEvent: vi.fn(),
}));
vi.mock("@mobile/ui/choices", () => ({ showChoices: vi.fn() }));
vi.mock("@mobile/components/SessionChangesModal", () => ({
  hostWorkspaceRpcClient: () => null,
  SessionChangesModal: () => null,
}));
vi.mock("@mobile/components/SessionNotesDrawer", () => ({
  SessionNotesDrawer: () => null,
}));
vi.mock("@mobile/ui/notifications/SessionNotifications", () => ({
  SessionNotificationsSheet: () => null,
  useSessionOverride: () => null,
}));
vi.mock("@mobile/ui/BotQuestionSheet", () => ({ BotQuestionOver: () => null }));
vi.mock("@mobile/terminal/NativeTerminalSurface", () => ({
  getActiveNativeTerminalModule: () => null,
  resolveNativeTerminalSurface: () => ({ mode: "fallback" }),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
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
  SectionTitle: ({ children }: { children: string }) => <h2>{children}</h2>,
  StatusDot: () => null,
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel, accessibilityRole, onPress }: any) => {
    if (accessibilityRole === "link" && onPress) {
      return (
        <a
          role="link"
          data-testid={testID}
          aria-label={accessibilityLabel}
          onClick={(e) => {
            e.preventDefault();
            onPress();
          }}
        >
          {children}
        </a>
      );
    }
    return (
      <div
        data-testid={testID}
        aria-label={accessibilityLabel}
        role={accessibilityRole === "alert" ? "alert" : undefined}
      >
        {children}
      </div>
    );
  };
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    AppState: { currentState: "active" },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      addEventListener: () => ({ remove: () => undefined }),
    },
    Animated: {
      View: Box,
      Value: class {
        setValue() {}
        interpolate() {
          return "0deg";
        }
      },
      loop: () => ({ start: () => undefined, stop: () => undefined }),
      timing: () => ({}),
    },
    Easing: { linear: (v: number) => v },
    Keyboard: {
      addListener: () => ({ remove: () => undefined }),
      isVisible: () => false,
      dismiss: vi.fn(),
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Image: () => null,
    Linking: { openURL: (...args: unknown[]) => mocks.openURL(...args) },
    Alert: { alert: (...args: unknown[]) => mocks.alert(...args) },
    ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
    Platform: { OS: "ios", select: (obj: any) => obj.ios ?? obj.default },
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    ActivityIndicator: () => <span data-testid="spinner" />,
    RefreshControl: () => null,
    Modal: ({ visible, children }: any) =>
      visible ? <div role="dialog">{children}</div> : null,
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
      accessibilityRole,
      accessibilityState,
      testID,
    }: any) => (
      <button
        type="button"
        role={accessibilityRole === "tab" ? "tab" : "button"}
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityRole === "tab" ? accessibilityState?.selected : undefined}
        aria-pressed={accessibilityRole !== "tab" ? accessibilityState?.selected : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onPress?.();
        }}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, testID }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value}
        onInput={(event) => onChangeText?.(event.currentTarget.value)}
      />
    ),
    Switch: ({ value, onValueChange, disabled, accessibilityLabel, testID }: any) => (
      <input
        type="checkbox"
        role="switch"
        data-testid={testID}
        aria-label={accessibilityLabel}
        checked={Boolean(value)}
        disabled={disabled}
        onChange={(event) => onValueChange?.(event.currentTarget.checked)}
      />
    ),
    FlatList: ({ data, renderItem, ListHeaderComponent, ListEmptyComponent }: any) => (
      <div>
        {ListHeaderComponent}
        {data.length
          ? data.map((item: any, index: number) => (
              <div key={item.id ?? index}>{renderItem({ item, index })}</div>
            ))
          : ListEmptyComponent}
      </div>
    ),
  };
});

import IssuesBrowserScreen from "../app/issues/index";
import IssueDetailScreen from "../app/issues/[issueId]";
import NewIssueScreen from "../app/issues/new";
import SessionScreen from "../app/session/[sessionId]";
import { LinkedIssueChip } from "@mobile/components/issues/LinkedIssueChip";
import { IssuePipelineDrawer } from "@mobile/components/issues/IssuePipelineDrawer";
import { WorkClaimCollisionDialog } from "@mobile/components/issues/WorkClaimCollisionDialog";

function makeIssue(overrides: Partial<Issue> & { id: string; identifier: string }): Issue {
  return {
    provider: "linear",
    number: 636,
    title: "Multi-tracker Issues browser",
    url: `https://linear.app/procyonlabs/issue/${overrides.identifier}`,
    state: "In Progress",
    stateType: "started",
    labels: [{ id: "lbl-1", name: "mobile-parity", color: "#5b8def" }],
    assignees: [{ id: "u-1", name: "Paresh D." }],
    updatedAt: "2026-12-12T02:55:00Z",
    priorityName: "High",
    ...overrides,
  };
}

function makeIssueDetails(
  overrides: Partial<IssueDetails> & { id: string; identifier: string },
): IssueDetails {
  return {
    ...makeIssue(overrides),
    description:
      "When waking from background, check [safe docs](https://example.com/docs) and ignore [bad](javascript:alert(1)).",
    createdAt: "2026-12-11T10:00:00Z",
    priority: 1,
    repo: "procyonlabs/terminalx",
    capabilities: {
      workflowStates: true,
      closeReasons: true,
      priority: true,
      multiAssignee: false,
      maxAssignees: 1,
      readOnly: false,
    },
    ...overrides,
  };
}

function makeClaim(overrides: Partial<WorkClaim> = {}): WorkClaim {
  return {
    sessionId: "sess-maya",
    issue: { provider: "linear", id: "id-641", identifier: "PRO-641" },
    title: "ws-backoff-fix",
    branch: "maya/pro-641-ws-backoff",
    state: "working",
    isLocal: false,
    cloud: false,
    personName: "Maya K.",
    isYou: false,
    deviceLabel: "maya-mbp",
    idleSeconds: 240,
    ...overrides,
  };
}

function makePipeline(overrides: Partial<SanitizedPipeline> = {}): SanitizedPipeline {
  return {
    id: "pipe-636",
    projectId: "proj-1",
    issue: {
      provider: "linear",
      id: "id-636",
      identifier: "PRO-636",
      title: "Multi-tracker Issues browser",
      url: "https://linear.app/procyonlabs/issue/PRO-636",
    },
    branch: "paresh/pro-636-issues",
    author: { sessionId: "sess-author", tabId: "tab-author" },
    reviewer: { sessionId: "sess-reviewer", tabId: "tab-reviewer" },
    autoMerge: false,
    resolveConflicts: true,
    resolutions: 0,
    stopped: false,
    stage: "review",
    state: "working",
    round: 1,
    maxRounds: 3,
    pr: { number: 421, url: "https://github.com/procyonlabs/raccoon/pull/421", base: "main" },
    summary: "Reviewer inspecting 14 changed files.",
    events: [
      {
        at: "2026-12-12T02:58:00Z",
        stage: "review",
        kind: "review_started",
        message: "Assigned automated reviewer session.",
      },
    ],
    created: "2026-12-12T02:40:00Z",
    modified: "2026-12-12T02:58:00Z",
    ...overrides,
  };
}

const DEFAULT_NEW_SESSION_OPTIONS: NewSessionOptions = {
  projects: [{ id: "proj-1", name: "raccoon", git: true, lastUsed: true }],
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      available: true,
      installHint: "",
      effort: true,
      permissionModes: true,
      models: [{ id: "claude-opus-4-6", label: "Opus 4.6", isDefault: true, efforts: ["high"] }],
    },
  ],
  modes: [{ id: "auto", label: "Auto" }],
  defaultMode: "auto",
  nativeCodex: false,
  defaultAgent: "claude",
  defaultModel: "claude-opus-4-6",
};

function createMockApp(options: {
  scope?: DeviceScope;
  supported?: boolean;
  issues?: Issue[];
  claims?: WorkClaim[];
  detail?: IssueDetails;
  comments?: IssueComment[];
  pipelines?: SanitizedPipeline[];
} = {}) {
  const scope = options.scope ?? "driver";
  const supported = options.supported ?? true;
  const issues = options.issues ?? [
    makeIssue({ id: "id-636", identifier: "PRO-636", title: "Issues browser & pipeline" }),
    makeIssue({
      id: "id-641",
      identifier: "PRO-641",
      title: "Fix WebSocket reconnect backoff",
      priorityName: "Urgent",
      labels: [{ id: "lbl-2", name: "transport", color: "#d6a744" }],
    }),
    makeIssue({ id: "id-642", identifier: "PRO-642", title: "Unclaimed ready task" }),
  ];
  const claims = options.claims ?? [
    makeClaim({
      sessionId: "sess-you",
      issue: { provider: "linear", id: "id-636", identifier: "PRO-636" },
      personName: "You",
      isYou: true,
      isLocal: true,
      state: "working",
    }),
    makeClaim({
      sessionId: "sess-maya",
      issue: { provider: "linear", id: "id-641", identifier: "PRO-641" },
      personName: "Maya K.",
      isYou: false,
      deviceLabel: "maya-mbp",
      state: "working",
    }),
  ];
  const detail =
    options.detail ??
    makeIssueDetails({
      id: "id-641",
      identifier: "PRO-641",
      title: "Fix WebSocket reconnect backoff",
    });
  const comments = options.comments ?? [
    {
      id: "c-1",
      author: { id: "u-maya", name: "Maya K." },
      body: "Reproduced on iOS 18.4. See https://example.com/trace",
      createdAt: "2026-12-12T02:50:00Z",
      viewerCanEdit: false,
      viewerCanDelete: false,
    },
  ];
  const pipelines = options.pipelines ?? [makePipeline()];

  return {
    hosts: [],
    activeHost: {
      id: "host-1",
      label: "Mac Studio",
      hostName: "Mac Studio",
      endpoint: "localhost",
    },
    connectionStage: "connected",
    connectionAttempt: 0,
    connectionEpoch: 0,
    connection: {
      onEvent: () => () => undefined,
      reportError: vi.fn(),
      note: vi.fn(),
      retryNow: vi.fn(),
    },
    sessions: [
      {
        id: "sess-you",
        title: "pro-636-issues",
        project: "raccoon",
        worktree: "pro-636",
        branch: "paresh/pro-636-issues",
        issueRef: "PRO-636",
        modified: "2026-12-12T02:58:00Z",
        tabs: [{ id: "tab-1", harness: "claude", status: "in_progress" }],
      },
    ],
    retryConnection: vi.fn(),
    refreshSessions: vi.fn(async () => undefined),
    api: {
      features: vi.fn(async () => (supported ? { issuesPipeline: 1 } : {})),
      sessionControls: vi.fn(async () => false),
      transport: vi.fn(() => "relay"),
      reassemblesFragments: vi.fn(async () => false),
      tail: vi.fn(async () => ({ events: [], hasMore: false })),
      listNotes: vi.fn(async () => []),
      markRead: vi.fn(async () => undefined),
      subscribeSession: vi.fn(() => () => undefined),
      queueInput: vi.fn(async () => true),
      releaseInput: vi.fn(async () => undefined),
      deviceScope: vi.fn(async () => scope),
      canDrive: vi.fn(async () => scope === "driver"),
      hasIssuesPipeline: vi.fn(async () => supported),
      onFeaturesChanged: vi.fn(() => () => undefined),
      newSessionOptions: vi.fn(async () => DEFAULT_NEW_SESSION_OPTIONS),
      issuesList: vi.fn(async ({ provider }: { provider: string }) => ({
        provider,
        issues:
          provider === "jira"
            ? [
                makeIssue({
                  provider: "jira",
                  id: "jira-10",
                  identifier: "OPS-10",
                  title: "Audit Jira Cloud webhook",
                  url: "https://org.atlassian.net/browse/OPS-10",
                }),
              ]
            : issues,
        capabilities: {
          workflowStates: provider !== "github",
          closeReasons: provider === "github",
          priority: provider !== "github",
          multiAssignee: provider === "github",
          maxAssignees: provider === "github" ? 10 : 1,
          readOnly: false,
        },
      })),
      issuesProjects: vi.fn(async ({ provider }: { provider: string }) => ({
        provider,
        projects: provider === "jira" ? [{ id: "OPS", key: "OPS", name: "Operations" }] : [],
      })),
      issuesOptions: vi.fn(async ({ provider }: { provider: string }) => ({
        options: {
          provider,
          states: [
            { id: "st-todo", name: "To Do", type: "unstarted", color: "6b7280", position: 0 },
            { id: "st-done", name: "Done", type: "completed", color: "22c55e", position: 1 },
          ],
          closeReasons: [],
          members: [{ id: "u-you", name: "Paresh D." }],
          labels: [],
          priorities: [
            { value: 1, label: "Urgent" },
            { value: 2, label: "High" },
            { value: 3, label: "Medium" },
            { value: 4, label: "Low" },
          ],
          capabilities: {
            workflowStates: provider !== "github",
            closeReasons: provider === "github",
            priority: provider !== "github",
            multiAssignee: provider === "github",
            maxAssignees: provider === "github" ? 10 : 1,
            readOnly: false,
          },
        },
      })),
      issuesClaims: vi.fn(async () => ({
        provider: "linear",
        available: true,
        reason: null,
        now: Date.now(),
        claims,
      })),
      issuesGet: vi.fn(async ({ provider }: { provider: string }) => ({
        issue:
          provider === "jira"
            ? makeIssueDetails({
                provider: "jira",
                id: "jira-10",
                identifier: "OPS-10",
                title: "Audit Jira Cloud webhook",
                url: "https://org.atlassian.net/browse/OPS-10",
                capabilities: {
                  workflowStates: true,
                  closeReasons: false,
                  priority: true,
                  multiAssignee: false,
                  maxAssignees: 1,
                  readOnly: false,
                },
              })
            : detail,
      })),
      issuesComments: vi.fn(async () => ({ comments, nextCursor: null })),
      issuesComment: vi.fn(async ({ body }: { body: string }) => ({
        ok: true as const,
        value: {
          comment: {
            id: "c-new",
            author: { id: "u-you", name: "Paresh D." },
            body,
            createdAt: "2026-12-12T03:00:00Z",
            viewerCanEdit: true,
            viewerCanDelete: true,
          },
        },
      })),
      issuesCommentEdit: vi.fn(async ({ commentId, body }: { commentId: string; body: string }) => ({
        ok: true as const,
        value: {
          comment: {
            id: commentId,
            author: { id: "u-you", name: "Paresh D." },
            body,
            createdAt: "2026-12-12T03:00:00Z",
            viewerCanEdit: true,
            viewerCanDelete: true,
          },
        },
      })),
      issuesCommentDelete: vi.fn(async () => ({
        ok: true as const,
        value: { deleted: true },
      })),
      issuesCreate: vi.fn(async (params: any) => ({
        ok: true as const,
        value: {
          issue: makeIssueDetails({
            provider: params.provider,
            id: "created-99",
            identifier: params.provider === "github" ? "#99" : "PRO-699",
            title: params.title,
            description: params.description ?? "",
          }),
        },
      })),
      issuesUpdate: vi.fn(async (params: any) => ({
        ok: true as const,
        value: {
          issue: {
            ...detail,
            title: params.title ?? detail.title,
            description: params.description ?? detail.description,
          },
        },
      })),
      createSession: vi.fn(async () => ({
        created: true as const,
        sessionId: "sess-created-1",
        tabId: "tab-created-1",
        title: "PRO-641: Fix WebSocket reconnect backoff",
        native: false,
      })),
      pipelineStatus: vi.fn(async () => ({
        pipeline: pipelines[0] ?? null,
        pipelines,
        settings: {
          enabled: true,
          autoMerge: false,
          resolveConflicts: true,
          maxResolutions: 2,
          requirePerson: true,
          maxRounds: 3,
          mergeMethod: "squash",
        },
      })),
      pipelineStart: vi.fn(async () => ({
        ok: true as const,
        value: { pipeline: makePipeline({ stage: "work", state: "working" }), authorBrief: "Go" },
      })),
      pipelinePause: vi.fn(async () => ({
        ok: true as const,
        value: { pipeline: makePipeline({ state: "stopped", stopped: true }) },
      })),
      pipelineResume: vi.fn(async () => ({
        ok: true as const,
        value: { pipeline: makePipeline({ state: "working", stopped: false }) },
      })),
      pipelineCancel: vi.fn(async () => ({
        ok: true as const,
        value: { pipeline: makePipeline({ state: "stopped", stopped: true }), cancelled: true as const },
      })),
      pipelineConfigure: vi.fn(async (params: any) => ({
        ok: true as const,
        value: {
          pipeline: makePipeline({ autoMerge: Boolean(params.autoMerge) }),
          settings: null,
        },
      })),
    },
  };
}

let container: HTMLDivElement;
let root: Root;

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.theme = { name: "Den", palette: themePalette("Den", "dark") };
  mocks.params = {};
  mocks.push.mockClear();
  mocks.replace.mockClear();
  mocks.back.mockClear();
  mocks.setParams.mockClear();
  mocks.alert.mockClear();
  mocks.openURL.mockClear();
  mocks.copyString.mockClear();
  mocks.app = createMockApp();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PRO-636 IssuesBrowserScreen", () => {
  it("renders GitHub/Linear/Jira switcher, Jira project picker, claim badges, claim filters, and Driver New issue button", async () => {
    await act(async () => {
      root.render(<IssuesBrowserScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-row-PRO-636"]')).not.toBeNull();
    });

    // Provider switcher with GitHub, Linear, and full read/write Jira
    expect(container.querySelector('[data-testid="provider-tab-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="provider-tab-linear"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="provider-tab-jira"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="jira-readonly-badge"]')).toBeNull();

    // Live Team Work Claim badges
    expect(container.querySelector('[data-testid="claim-badge-you-PRO-636"]')?.textContent).toContain(
      "You · Session active",
    );
    expect(
      container.querySelector('[data-testid="claim-badge-other-PRO-641"]')?.textContent,
    ).toContain("Claimed by Maya K.");

    // Driver sees + New issue button and can open /issues/new
    const newBtn = container.querySelector('[data-testid="new-issue-button"]') as HTMLButtonElement;
    expect(newBtn).not.toBeNull();
    await act(async () => {
      newBtn.click();
    });
    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/issues/new" }),
    );

    // Work-claim filters: Hide claimed -> only PRO-642 remains
    await act(async () => {
      (container.querySelector('[data-testid="issues-menu"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="claim-filter-hide_claimed"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="issue-row-PRO-642"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="issue-row-PRO-636"]')).toBeNull();
    expect(container.querySelector('[data-testid="issue-row-PRO-641"]')).toBeNull();

    // Only mine -> only PRO-636 remains
    await act(async () => {
      (container.querySelector('[data-testid="issues-menu"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="claim-filter-only_mine"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="issue-row-PRO-636"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="issue-row-PRO-642"]')).toBeNull();

    // Reset claim filter to All, then switch to Jira -> loads Jira projects, shows OPS-10, and keeps + New issue enabled for Drivers
    await act(async () => {
      (container.querySelector('[data-testid="issues-menu"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="claim-filter-all"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="provider-tab-jira"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-row-OPS-10"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="jira-project-switcher"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="jira-readonly-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="new-issue-button"]')).not.toBeNull();
  });

  it("forwards search, assignedToMe, and label filters to issuesList", async () => {
    await act(async () => {
      root.render(<IssuesBrowserScreen />);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-row-PRO-636"]')).not.toBeNull();
    });

    const searchInput = container.querySelector(
      '[data-testid="issues-search-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, "backoff");
    });
    const openMenu = () => act(async () => {
      (container.querySelector('[data-testid="issues-menu"]') as HTMLButtonElement).click();
    });
    await openMenu();
    await act(async () => {
      (container.querySelector('[data-testid="filter-assigned-to-me"]') as HTMLButtonElement).click();
    });
    await openMenu();
    await act(async () => {
      (
        container.querySelector('[data-testid="label-filter-mobile-parity"]') as HTMLButtonElement
      ).click();
    });

    await waitFor(() => {
      expect(mocks.app.api.issuesList).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "linear",
          search: "backoff",
          assignedToMe: true,
          labels: ["mobile-parity"],
        }),
      );
    });

    // Each filter stands over the list, and a tap takes it off.
    expect(container.querySelector('[data-testid="narrowed-label"]')?.textContent).toBe("mobile-parity");
    await act(async () => {
      (container.querySelector('[data-testid="narrowed-assigned"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="narrowed-assigned"]')).toBeNull();
    await waitFor(() => {
      expect(mocks.app.api.issuesList.mock.lastCall?.[0]?.assignedToMe).toBeFalsy();
    });
  });

  it("hides + New issue button for Viewer devices and supports Light Den theme", async () => {
    mocks.theme = { name: "Den", palette: themePalette("Den", "light") };
    mocks.app = createMockApp({ scope: "viewer" });

    await act(async () => {
      root.render(<IssuesBrowserScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-row-PRO-636"]')).not.toBeNull();
    });

    expect(container.querySelector('[data-testid="new-issue-button"]')).toBeNull();
  });

  it("auto-selects default project for GitHub issues and renders a clean setup state when Linear is not connected", async () => {
    mocks.app = createMockApp();
    mocks.app.api.issuesList.mockImplementation(async ({ provider, projectId }: any) => {
      if (provider === "linear") {
        throw new Error("Linear is not connected, or its API key was revoked. Add a key in Settings → Connections.");
      }
      if (provider === "github" && !projectId) {
        throw new Error("GitHub issues.list requires projectId or sessionId");
      }
      return {
        provider,
        issues: [
          makeIssue({
            provider: "github",
            id: "gh-42",
            identifier: "#42",
            title: "Fix mobile reconnect",
          }),
        ],
        capabilities: {
          workflowStates: false,
          closeReasons: true,
          priority: false,
          multiAssignee: true,
          maxAssignees: 10,
          readOnly: false,
        },
      };
    });

    await act(async () => {
      root.render(<IssuesBrowserScreen />);
    });

    // Linear not connected: clean setup state with Retry, no red error banner, no bogus "No matching issues"
    await waitFor(() => {
      expect(container.querySelector('[data-testid="issues-setup-state"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="issues-setup-state"]')?.textContent).toContain("Linear isn’t connected");
    expect(container.querySelector('[data-testid="issues-error-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="issues-empty-state"]')).toBeNull();

    // Switching to GitHub auto-passes projectId from newSessionOptions and loads GitHub issues cleanly
    await act(async () => {
      (container.querySelector('[data-testid="provider-tab-github"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-row-#42"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="github-project-switcher"]')).not.toBeNull();
    expect(mocks.app.api.issuesList).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "github", projectId: "proj-1" }),
    );
  });

  it("shows unsupported-host message when host does not advertise issuesPipeline", async () => {
    mocks.app = createMockApp({ supported: false });

    await act(async () => {
      root.render(<IssuesBrowserScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="issues-unsupported-state"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("Update TerminalX on this computer");
  });
});

describe("PRO-636 IssueDetailScreen, Collision Dialog & Safe Markdown", () => {
  it("renders safe Markdown, warns on teammate work-claim collision before starting session, and posts comments", async () => {
    mocks.params = { issueId: "id-641", provider: "linear" };

    await act(async () => {
      root.render(<IssueDetailScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="issue-description-markdown"]')).not.toBeNull();
    });

    // Safe Markdown blocks javascript: links and guards external links with confirmation
    const links = [...container.querySelectorAll('[role="link"]')];
    expect(links.some((a) => a.textContent?.includes("bad"))).toBe(false);
    const safeDocLink = links.find((a) => a.textContent?.includes("safe docs"));
    expect(safeDocLink).toBeDefined();
    await act(async () => {
      (safeDocLink as HTMLElement).click();
    });
    expect(mocks.openURL).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith(
      "Open external link?",
      expect.stringContaining("example.com"),
      expect.any(Array),
    );

    // Live work claim banner visible
    expect(container.querySelector('[data-testid="live-work-claim-banner"]')?.textContent).toContain(
      "Claimed by Maya K.",
    );

    // Start session CTA intercepts with WorkClaimCollisionDialog before calling createSession
    const startBtn = container.querySelector(
      '[data-testid="start-session-from-issue-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    expect(mocks.app.api.createSession).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="work-claim-collision-dialog"]')).not.toBeNull();
    expect(container.textContent).toContain("Already claimed by Maya K.");

    // Confirming "Start anyway" creates the linked session and navigates to it
    await act(async () => {
      (container.querySelector('[data-testid="collision-confirm-button"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.createSession).toHaveBeenCalledTimes(1);
    });
    expect(mocks.app.api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId: "proj-1", useWorktree: true },
        issue: expect.objectContaining({
          provider: "linear",
          id: "id-641",
          identifier: "PRO-641",
        }),
      }),
    );
    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: "/session/[sessionId]",
        params: expect.objectContaining({
          sessionId: "sess-created-1",
          tabId: "tab-created-1",
        }),
      }),
    );

    // Driver comment composer posts comment
    const commentInput = container.querySelector(
      '[data-testid="issue-comment-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(commentInput, "Looks good to ship");
    });
    await act(async () => {
      (container.querySelector('[data-testid="post-comment-button"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.issuesComment).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "linear", id: "id-641", body: "Looks good to ship" }),
      );
    });

    // Driver inline Edit sheet updates issue
    await act(async () => {
      (container.querySelector('[data-testid="edit-issue-button"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="edit-issue-sheet"]')).not.toBeNull();
    const editTitle = container.querySelector(
      '[data-testid="edit-issue-title-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(editTitle, "Fix WebSocket reconnect backoff cleanly");
    });
    await act(async () => {
      (container.querySelector('[data-testid="save-issue-edit-button"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.issuesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "linear",
          id: "id-641",
          title: "Fix WebSocket reconnect backoff cleanly",
        }),
      );
    });
  });

  it("enables editing, workflow state transitions, and commenting on Jira issues for Drivers", async () => {
    mocks.params = { issueId: "jira-10", provider: "jira" };

    await act(async () => {
      root.render(<IssueDetailScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="edit-issue-button"]')).not.toBeNull();
    });

    expect(container.querySelector('[data-testid="detail-jira-readonly-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="issue-comment-composer"]')).not.toBeNull();

    // Open Edit sheet and transition workflow status to Done
    await act(async () => {
      (container.querySelector('[data-testid="edit-issue-button"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="edit-issue-state-st-done"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="save-issue-edit-button"]') as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(mocks.app.api.issuesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "jira",
          id: "jira-10",
          state: { kind: "workflow_state", stateId: "st-done" },
        }),
      );
    });
  });
});

describe("PRO-636 NewIssueScreen", () => {
  it("supports Jira, Linear, and GitHub issue creation and navigates to detail page", async () => {
    mocks.params = { provider: "jira", jiraProjectKey: "OPS" };

    await act(async () => {
      root.render(<NewIssueScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="new-issue-provider-selector"]')).not.toBeNull();
    });

    expect(container.querySelector('[data-testid="new-issue-provider-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="new-issue-provider-linear"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="new-issue-provider-jira"]')).not.toBeNull();

    const titleInput = container.querySelector(
      '[data-testid="new-issue-title-input"]',
    ) as HTMLInputElement;
    const descInput = container.querySelector(
      '[data-testid="new-issue-description-input"]',
    ) as HTMLInputElement;
    const labelsInput = container.querySelector(
      '[data-testid="new-issue-labels-input"]',
    ) as HTMLInputElement;

    await act(async () => {
      setInputValue(titleInput, "Add pipeline cancel confirmation");
      setInputValue(descInput, "Prevent accidental pipeline cancellation on phone.");
      setInputValue(labelsInput, "mobile, pipeline");
    });

    await act(async () => {
      (container.querySelector('[data-testid="new-issue-priority-2"]') as HTMLButtonElement).click();
    });

    await act(async () => {
      (container.querySelector('[data-testid="create-issue-submit-button"]') as HTMLButtonElement).click();
    });

    await waitFor(() => {
      expect(mocks.app.api.issuesCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "jira",
          teamId: "OPS",
          title: "Add pipeline cancel confirmation",
          description: "Prevent accidental pipeline cancellation on phone.",
          labels: ["mobile", "pipeline"],
          priority: 2,
        }),
      );
    });

    expect(mocks.replace).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: "/issues/[issueId]",
        params: expect.objectContaining({ issueId: "created-99", provider: "jira" }),
      }),
    );
  });

  it("blocks Viewer devices from creating issues", async () => {
    mocks.app = createMockApp({ scope: "viewer" });

    await act(async () => {
      root.render(<NewIssueScreen />);
    });

    await waitFor(() => {
      expect(container.textContent).toContain("View-only device");
    });
    expect(container.querySelector('[data-testid="create-issue-submit-button"]')).toBeNull();
  });
});

describe("PRO-636 LinkedIssueChip, IssuePipelineDrawer & WorkClaimCollisionDialog", () => {
  it("holds the merge switch on in Trial, for a run and for a project about to start one", async () => {
    const onConfigure = vi.fn();
    const onStart = vi.fn();
    const show = async (props: Partial<React.ComponentProps<typeof IssuePipelineDrawer>>) => {
      await act(async () => {
        root.render(<IssuePipelineDrawer visible pipeline={null} canMutate onClose={vi.fn()} onConfigure={onConfigure} onStart={onStart} {...props} />);
      });
      return container.querySelector('[data-testid="confirm-auto-merge-switch"]') as HTMLInputElement;
    };
    const held = await show({ pipeline: makePipeline({ autoMerge: false, trial: { decisions: [] } }) });
    expect([held.checked, held.disabled]).toEqual([true, true]);
    expect(container.textContent).toContain("This run is in Trial. Leave Trial on your computer first.");
    // Left: the switch is the run's own again.
    expect((await show({ pipeline: makePipeline({ autoMerge: false, trial: { decisions: [], leftAt: "2026-12-22T10:00:00Z" } }) })).disabled).toBe(false);

    const settings = { enabled: true, trial: true, autoMerge: false, maxResolutions: 3, requirePerson: false, maxRounds: 3, mergeMethod: "merge" };
    expect((await show({ settings, sessionId: "s", tabId: "t" })).disabled).toBe(true);
    await act(async () => {
      (container.querySelector('[data-testid="start-pipeline-button"]') as HTMLButtonElement).click();
    });
    expect(onStart).toHaveBeenCalledWith({ sessionId: "s", tabId: "t", autoMerge: false });
    expect(onConfigure).not.toHaveBeenCalled();
  });

  it("renders LinkedIssueChip and IssuePipelineDrawer with 6 stages, reviewer jump, auto-merge toggle, and Driver controls", async () => {
    const onPause = vi.fn();
    const onCancel = vi.fn();
    const onConfigure = vi.fn();
    const onJumpToSession = vi.fn();
    const onClose = vi.fn();
    const pipeline = makePipeline();

    await act(async () => {
      root.render(
        <>
          <LinkedIssueChip issueRef="PRO-636" pipeline={pipeline} onPress={vi.fn()} />
          <IssuePipelineDrawer
            visible
            pipeline={pipeline}
            canMutate
            onClose={onClose}
            onPause={onPause}
            onCancel={onCancel}
            onConfigure={onConfigure}
            onJumpToSession={onJumpToSession}
          />
        </>,
      );
    });

    // Compact LinkedIssueChip shows identifier & stage progress
    const chip = container.querySelector('[data-testid="linked-issue-chip"]');
    expect(chip?.textContent).toContain("PRO-636");
    expect(chip?.textContent).toContain("Reviewing · 3/6");

    // 6-stage pipeline stepper labels
    const stepper = container.querySelector('[data-testid="pipeline-stepper"]')?.textContent ?? "";
    for (const label of [
      "Working",
      "PR opened",
      "Reviewing",
      "Addressing feedback",
      "CI checks",
      "Ready to merge / merged",
    ]) {
      expect(stepper).toContain(label);
    }

    // Jump to reviewer session
    await act(async () => {
      (container.querySelector('[data-testid="jump-reviewer-button"]') as HTMLButtonElement).click();
    });
    expect(onJumpToSession).toHaveBeenCalledWith({
      sessionId: "sess-reviewer",
      tabId: "tab-reviewer",
    });

    // Per-run auto-merge confirmation toggle (initially autoMerge=false => confirm=true; toggling OFF sets autoMerge=true)
    const toggle = container.querySelector(
      '[data-testid="confirm-auto-merge-switch"]',
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => {
      toggle.click();
    });
    expect(onConfigure).toHaveBeenCalledWith({ pipelineId: "pipe-636", autoMerge: true });

    // Driver Pause control
    await act(async () => {
      (container.querySelector('[data-testid="pause-pipeline-button"]') as HTMLButtonElement).click();
    });
    expect(onPause).toHaveBeenCalledWith("pipe-636");

    // Driver Cancel control requires inline confirmation
    await act(async () => {
      (container.querySelector('[data-testid="cancel-pipeline-button"]') as HTMLButtonElement).click();
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="pipeline-cancel-confirm"]')).not.toBeNull();
    await act(async () => {
      (
        container.querySelector('[data-testid="confirm-cancel-pipeline-button"]') as HTMLButtonElement
      ).click();
    });
    expect(onCancel).toHaveBeenCalledWith("pipe-636");
  });

  it("shows Resume on paused pipeline, Start when no pipeline exists, and disables mutations for Viewer", async () => {
    const onResume = vi.fn();
    const onStart = vi.fn();

    // Paused pipeline -> Resume button
    await act(async () => {
      root.render(
        <IssuePipelineDrawer
          visible
          pipeline={makePipeline({ state: "stopped", stopped: true })}
          canMutate
          onClose={vi.fn()}
          onResume={onResume}
        />,
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="resume-pipeline-button"]') as HTMLButtonElement).click();
    });
    expect(onResume).toHaveBeenCalledWith("pipe-636");

    // No active pipeline -> Start button
    await act(async () => {
      root.render(
        <IssuePipelineDrawer
          visible
          pipeline={null}
          sessionId="sess-1"
          tabId="tab-1"
          issueRef="PRO-636"
          canMutate
          onClose={vi.fn()}
          onStart={onStart}
        />,
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="start-pipeline-button"]') as HTMLButtonElement).click();
    });
    expect(onStart).toHaveBeenCalledWith({
      sessionId: "sess-1",
      tabId: "tab-1",
      autoMerge: false,
    });

    // Viewer scope -> read-only notice, no Pause/Cancel buttons, disabled switch
    await act(async () => {
      root.render(
        <IssuePipelineDrawer
          visible
          pipeline={makePipeline()}
          canMutate={false}
          onClose={vi.fn()}
          onPause={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-testid="pipeline-viewer-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="pause-pipeline-button"]')).toBeNull();
    expect(
      (container.querySelector('[data-testid="confirm-auto-merge-switch"]') as HTMLInputElement)
        .disabled,
    ).toBe(true);
  });

  it("renders WorkClaimCollisionDialog with Cancel and Start anyway callbacks", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    await act(async () => {
      root.render(
        <WorkClaimCollisionDialog
          visible
          issueIdentifier="PRO-641"
          collision={{
            hasCollision: true,
            byOthers: [makeClaim()],
            byYou: [],
            warning: "Maya K. is already working on PRO-641. Start another session anyway?",
          }}
          branchPreview="pro-641-fix-websocket"
          onCancel={onCancel}
          onConfirm={onConfirm}
        />,
      );
    });

    expect(container.textContent).toContain("Already claimed by Maya K.");
    expect(container.textContent).toContain("pro-641-fix-websocket");

    await act(async () => {
      (container.querySelector('[data-testid="collision-cancel-button"]') as HTMLButtonElement).click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      (container.querySelector('[data-testid="collision-confirm-button"]') as HTMLButtonElement).click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("wires LinkedIssueChip and IssuePipelineDrawer inside SessionScreen when issuesPipeline is supported", async () => {
    mocks.params = { sessionId: "sess-you", tabId: "tab-1", hostId: "host-1" };

    await act(async () => {
      root.render(<SessionScreen />);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-testid="linked-issue-chip"]')).not.toBeNull();
    });

    const chip = container.querySelector('[data-testid="linked-issue-chip"]') as HTMLButtonElement;
    expect(chip.textContent).toContain("PRO-636");
    expect(chip.textContent).toContain("Reviewing · 3/6");

    // Tap LinkedIssueChip -> opens IssuePipelineDrawer
    await act(async () => {
      chip.click();
    });
    expect(container.querySelector('[data-testid="issue-pipeline-drawer"]')).not.toBeNull();

    // Jump to reviewer session from the SessionScreen drawer
    await act(async () => {
      (container.querySelector('[data-testid="jump-reviewer-button"]') as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: { sessionId: "sess-reviewer", tabId: "tab-reviewer", hostId: "host-1" },
    });
  });

  it("omits LinkedIssueChip in SessionScreen when host lacks issuesPipeline capability", async () => {
    mocks.app = createMockApp({ supported: false });
    mocks.params = { sessionId: "sess-you", tabId: "tab-1", hostId: "host-1" };

    await act(async () => {
      root.render(<SessionScreen />);
    });

    await waitFor(() => {
      expect(mocks.app.api.features).toHaveBeenCalled();
    });
    expect(container.querySelector('[data-testid="linked-issue-chip"]')).toBeNull();
    expect(mocks.app.api.pipelineStatus).not.toHaveBeenCalled();
  });
});
