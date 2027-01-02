// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DeviceScope,
  RunPiece,
  SanitizedRun,
  SanitizedSwarmMember,
  SanitizedSwarmOverview,
  SwarmBoardMessage,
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
  swarmListeners: new Set<() => void>(),
  runsListeners: new Set<() => void>(),
  featureListeners: new Set<() => void>(),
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
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-pro639" }));
vi.mock("../modules/paste-image", () => ({ addPasteImageListener: () => () => undefined }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(),
  hasImageAsync: async () => false,
  getImageAsync: async () => null,
}));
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
vi.mock("@mobile/components/SessionNotesDrawer", () => ({ SessionNotesDrawer: () => null }));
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
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyState: ({ title, detail }: { title: string; detail: string }) => (
    <div>
      <div>{title}</div>
      <div>{detail}</div>
    </div>
  ),
  StatusDot: () => null,
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityRole }: any) => (
    <div data-testid={testID} role={accessibilityRole === "alert" ? "alert" : undefined}>
      {children}
    </div>
  );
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
    View: Box,
    Text: ({ children, testID, accessibilityRole }: any) => (
      <span data-testid={testID} role={accessibilityRole === "alert" ? "alert" : undefined}>
        {children}
      </span>
    ),
    KeyboardAvoidingView: Box,
    ScrollView: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
    RefreshControl: () => null,
    ActivityIndicator: () => <span data-testid="spinner" />,
    Image: () => null,
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: vi.fn() },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Alert: { alert: (...args: unknown[]) => mocks.alert(...args) },
    Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    Platform: { OS: "ios", select: ({ default: fallback }: any) => fallback },
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState, testID }: any) => (
      <button
        type="button"
        data-testid={testID}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        aria-expanded={accessibilityState?.expanded}
        disabled={disabled}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, testID }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value ?? ""}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    FlatList: ({ data, renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: any) => (
      <div>
        {ListHeaderComponent}
        {data?.length
          ? data.map((item: unknown, i: number) => <div key={i}>{renderItem({ item })}</div>)
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});

import SessionScreen from "../app/session/[sessionId]";
import SwarmScreen from "../app/swarm/[sessionId]";
import { SwarmMembersTab } from "./components/swarm/SwarmMembersTab";
import OrchestratorRunScreen from "../app/run/[runId]";
import {
  deriveArtifactTimeline,
  deriveWorkGroups,
  initialsOf,
  parseMessageSegments,
  pieceDisplayMeta,
  selectPrimarySessionRun,
  shortModelName,
} from "./components/swarm/swarm-format";

function makeMember(
  name: string,
  state: SanitizedSwarmMember["state"],
  overrides: Partial<SanitizedSwarmMember> = {},
): SanitizedSwarmMember {
  return {
    id: `m-${name}`,
    name,
    role: name === "coordinator" ? "Coordinator" : "Engineer",
    model: "claude-sonnet-4-6",
    desiredModel: "claude-sonnet-4-6",
    appliedModel: "claude-sonnet-4-6",
    state,
    wakeMode: "mentions",
    waitSince: 0,
    lastReadSeq: 10,
    lastNudgedSeq: 10,
    lastParkBlockedSeq: 0,
    desiredState: state === "killed" ? "KILLED" : "RUNNING",
    phase: state === "killed" ? "KILLED" : "RUNNING",
    ownedSlice: `mobile/src/${name}/*`,
    workspaceMode: "share",
    hasIsolatedWorktree: state !== "killed",
    machineTarget: { kind: "local", hostId: "mac", label: "Mac Studio" },
    sessionId: `sess-${name}`,
    tabId: `tab-${name}`,
    lastPostSeq: 10,
    ...overrides,
  };
}

function makeSwarm(members: SanitizedSwarmMember[]): SanitizedSwarmOverview {
  return {
    swarmId: "swarm-1",
    title: "Phase 3 Mobile Parity",
    goal: "Ship PRO-639 live swarm board and orchestrator runs on mobile.",
    projectId: "raccoon",
    createdAt: new Date(Date.now() - 42 * 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
    latestSeq: 48,
    lastReadSeq: 46,
    overview: {
      version: 1,
      revision: 3,
      source: "coordinator",
      updatedAt: new Date().toISOString(),
      overview: {
        version: 1,
        goal: {
          title: "Phase 3 Mobile Parity",
          line: "Ship PRO-639 live swarm board and orchestrator runs on mobile.",
        },
        tasks: [
          {
            id: "wg-rpc",
            title: "Phone RPC & Coalescing",
            owners: ["p3-phone-rpc"],
            state: "active",
            progress: { done: 3, total: 4 },
            note: "src-tauri/src/phone/rpc.rs",
          },
          {
            id: "wg-data",
            title: "Mobile Data Hooks",
            owners: ["p3-mobile-data"],
            state: "blocked",
            progress: { done: 1, total: 2 },
            note: "Waiting on RPC schema",
          },
          {
            id: "wg-design",
            title: "Superdesign Boards",
            owners: ["p3-designer-b"],
            state: "done",
            progress: { done: 6, total: 6 },
          },
        ],
        threads: [],
      },
    } as any,
    tasks: [
      { id: "t-rpc", title: "Phone RPC Wire Contract", status: "done", owner: "p3-phone-rpc", dependsOn: [] },
      { id: "t-data", title: "Mobile Data Hooks", status: "inProgress", owner: "p3-mobile-data", dependsOn: ["t-rpc"] },
      { id: "t-qa", title: "Integration Gate", status: "blocked", owner: "p3-qa-runner", dependsOn: ["t-data"] },
    ],
    threads: [],
    memberCounts: {
      total: members.length,
      live: members.filter((m) => m.state !== "killed").length,
      working: members.filter((m) => m.state === "working").length,
      waiting: members.filter((m) => m.state === "waiting").length,
      blocked: members.filter((m) => m.state === "blocked").length,
      stopped: members.filter((m) => m.state === "stopped").length,
      done: members.filter((m) => m.state === "done").length,
      killed: members.filter((m) => m.state === "killed").length,
    },
    hostStats: { busy: true, toolEvents: 12, toolFailures: 0, errors: [] },
    workers: members,
  };
}

function makeBoardMessages(): SwarmBoardMessage[] {
  const now = new Date().toISOString();
  return [
    {
      seq: 46,
      sender: "coordinator",
      text: "@p3-phone-rpc please lock the `swarm.changed` contract so @p3-mobile-data can proceed.",
      createdAt: now,
      mentions: ["p3-phone-rpc", "p3-mobile-data"],
      isDone: false,
      tags: ["decision"],
    },
    {
      seq: 47,
      sender: "p3-phone-rpc",
      text: "@p3-mobile-data Phone RPC contract locked in rpc.rs, cargo test green.",
      createdAt: now,
      mentions: ["p3-mobile-data"],
      replyToSeq: 46,
      isDone: true,
      tags: ["contract"],
    },
    {
      seq: 48,
      sender: "p3-mobile-data",
      text: "@coordinator Superdesign screenshot spec verified, ready for mobile UI.",
      createdAt: now,
      mentions: ["coordinator"],
      isDone: false,
      tags: ["screenshot"],
    },
  ];
}

function makePiece(
  id: string,
  state: RunPiece["state"],
  overrides: Partial<RunPiece> = {},
): RunPiece {
  return {
    id,
    title: `Piece ${id}`,
    brief: { goal: "g", why: "w", scope: "s", outOfScope: "", known: [], readFirst: [], limits: [] },
    owns: [`mobile/src/${id}.ts`],
    dependsOn: [],
    doneChecks: [{ type: "command", run: "pnpm --dir mobile test" }],
    kind: "scoped-code",
    agent: "claude",
    model: "claude-sonnet-4-6",
    tier: "mid",
    readsUntrusted: false,
    attempts: 1,
    estimate: { low: 0.3, high: 0.6 },
    worker: { sessionId: `worker-sess-${id}`, tabId: `worker-tab-${id}` },
    state,
    ...overrides,
  };
}

function makeRun(
  state: SanitizedRun["state"],
  pieces: RunPiece[],
  overrides: Partial<SanitizedRun> = {},
): SanitizedRun {
  return {
    id: "run-14",
    lead: { sessionId: "lead-session", tabId: "lead-tab" },
    projectId: "raccoon",
    goal: "Ship Phase 3 mobile swarm and orchestrator UI.",
    state,
    budget: { dollars: 8 },
    limits: { workers: 3, dollars: 8, points: "none", ceiling: "none" },
    estimate: { low: 1.4, high: 2.8 },
    costUsd: 1.84,
    pieces,
    workerMode: "auto",
    merge: { into: "feat/pro-639" },
    created: "2026-12-11T10:00:00Z",
    modified: "2026-12-11T10:15:00Z",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

const render = async (node: ReactNode) => {
  await act(async () => {
    root.render(node);
  });
};

const clickByTestId = async (testId: string) => {
  const el = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Element not found: ${testId}`);
  await act(async () => {
    el.click();
  });
};

const typeByTestId = async (testId: string, value: string) => {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  if (!input) throw new Error(`Input not found: ${testId}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

function setupAppMock(options: {
  supported?: boolean;
  scope?: DeviceScope;
  swarm?: SanitizedSwarmOverview | null;
  members?: SanitizedSwarmMember[];
  messages?: SwarmBoardMessage[];
  hasMoreBoard?: boolean;
  runs?: SanitizedRun[];
  runDetail?: SanitizedRun | null;
} = {}) {
  const supported = options.supported ?? true;
  const scope: DeviceScope = options.scope ?? "driver";
  const members = options.members ?? [
    makeMember("coordinator", "working", { model: "claude-opus-4-6", workspaceMode: "inherit" }),
    makeMember("p3-phone-rpc", "working", { model: "gpt-5.4" }),
    makeMember("p3-mobile-data", "waiting", { model: "gemini-4-neon" }),
    makeMember("p3-qa-runner", "stopped", { model: "claude-sonnet-4-6" }),
    makeMember("p3-legacy-audit", "killed", { hasIsolatedWorktree: false }),
  ];
  const swarm = options.swarm === undefined ? makeSwarm(members) : options.swarm;
  let currentMessages = [...(options.messages ?? makeBoardMessages())];
  let currentRun = options.runDetail ?? null;
  const runs = options.runs ?? (currentRun ? [currentRun] : []);

  const api = {
    features: vi.fn(async () => (supported ? { swarmOrchestration: 1 } : {})),
    onFeaturesChanged: (cb: () => void) => {
      mocks.featureListeners.add(cb);
      return () => mocks.featureListeners.delete(cb);
    },
    deviceScope: vi.fn(async () => scope),
    hasSwarmOrchestration: vi.fn(async () => supported),
    models: vi.fn(async () => [
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", harness: "claude" },
      { id: "gpt-5.4", label: "GPT-5.4", harness: "codex" },
      { id: "gemini-4-neon", label: "Gemini 4 Neon", harness: "gemini" },
    ]),
    swarmOverview: vi.fn(async () => ({ swarm, swarms: [] })),
    swarmMembers: vi.fn(async () => ({ swarmId: swarm?.swarmId ?? "swarm-1", members, head: 48 })),
    swarmBoard: vi.fn(async (params: { since?: number }) => {
      if ((params.since ?? 0) > 0 && options.hasMoreBoard) {
        const extra: SwarmBoardMessage = {
          seq: 49,
          sender: "p3-phone-rpc",
          text: "@coordinator Loaded incremental page seq 49",
          createdAt: new Date().toISOString(),
          mentions: ["coordinator"],
          isDone: false,
        };
        currentMessages = [...currentMessages, extra];
        return {
          swarmId: swarm?.swarmId ?? "swarm-1",
          messages: [extra],
          head: 49,
          nextSince: 49,
          hasMore: false,
        };
      }
      return {
        swarmId: swarm?.swarmId ?? "swarm-1",
        messages: currentMessages,
        head: currentMessages[currentMessages.length - 1]?.seq ?? 0,
        nextSince: currentMessages[currentMessages.length - 1]?.seq ?? 0,
        hasMore: Boolean(options.hasMoreBoard),
      };
    }),
    swarmSubscribe: vi.fn(async () => ({ subscriptionId: "sub-1", swarmId: "swarm-1", head: 48 })),
    swarmUnsubscribe: vi.fn(async () => ({ removed: true })),
    onSwarmChanged: (cb: () => void) => {
      mocks.swarmListeners.add(cb);
      return () => mocks.swarmListeners.delete(cb);
    },
    swarmPostMessage: vi.fn(async (params: { text: string; replyToSeq?: number }) => {
      const msg: SwarmBoardMessage = {
        seq: 50,
        sender: "user",
        text: params.text,
        createdAt: new Date().toISOString(),
        mentions: [],
        replyToSeq: params.replyToSeq,
        isDone: false,
      };
      return { ok: true as const, value: { swarmId: "swarm-1", message: msg, head: 50 } };
    }),
    swarmAddWorker: vi.fn(async (params: any) => ({
      ok: true as const,
      value: {
        swarmId: "swarm-1",
        member: makeMember(params.name, "working", {
          model: params.model || "claude-sonnet-4-6",
          workspaceMode: params.workspaceMode ?? "share",
          brief: params.brief,
        }),
      },
    })),
    swarmSwitchModel: vi.fn(async (params: { name: string; model?: string | null }) => ({
      ok: true as const,
      value: {
        swarmId: "swarm-1",
        member: makeMember(params.name, "waiting", { model: params.model ?? "claude-opus-4-6" }),
      },
    })),
    swarmKillWorker: vi.fn(async (params: { name: string }) => ({
      ok: true as const,
      value: {
        swarmId: "swarm-1",
        member: makeMember(params.name, "killed", { hasIsolatedWorktree: false }),
      },
    })),
    swarmSetTitle: vi.fn(async (params: { title: string }) => ({
      ok: true as const,
      value: { swarmId: "swarm-1", title: params.title, updatedAt: new Date().toISOString() },
    })),
    runsList: vi.fn(async () => ({ runs })),
    runsGet: vi.fn(async () => ({ run: currentRun })),
    runsPieces: vi.fn(async () => ({
      runId: currentRun?.id ?? "run-14",
      state: currentRun?.state ?? "running",
      pieces: currentRun?.pieces ?? [],
      mergeOrder: (currentRun?.pieces ?? []).map((p) => p.id),
      ready: [],
      waiting: [],
    })),
    onRunsChanged: (cb: () => void) => {
      mocks.runsListeners.add(cb);
      return () => mocks.runsListeners.delete(cb);
    },
    runsApprovePlan: vi.fn(async () => {
      currentRun = makeRun("running", currentRun?.pieces ?? []);
      return { ok: true as const, value: { run: currentRun, started: ["P1"], waiting: [], failed: [] } };
    }),
    runsRejectPlan: vi.fn(async (_params: { runId: string; reason?: string }) => {
      currentRun = makeRun("planned", currentRun?.pieces ?? []);
      return {
        ok: true as const,
        value: { run: currentRun, stopped: [], rejected: true as const, reason: _params.reason ?? null },
      };
    }),
    runsCancel: vi.fn(async () => {
      currentRun = makeRun("stopped", currentRun?.pieces ?? []);
      return { ok: true as const, value: { run: currentRun, stopped: [] } };
    }),
    runsRetryPiece: vi.fn(async (params: { pieceId: string }) => ({
      ok: true as const,
      value: { run: currentRun!, pieceId: params.pieceId, retried: true as const },
    })),
    runsSendBackPiece: vi.fn(async (params: { pieceId: string }) => ({
      ok: true as const,
      value: { run: currentRun!, pieceId: params.pieceId, freshWorker: false, blocked: false, failed: [] },
    })),
    runsTakeOverPiece: vi.fn(async (params: { pieceId: string }) => ({
      ok: true as const,
      value: { run: currentRun!, pieceId: params.pieceId },
    })),
    runsWidenScope: vi.fn(async (params: { pieceId: string; own: string[] }) => ({
      ok: true as const,
      value: { run: currentRun!, pieceId: params.pieceId, added: params.own },
    })),
    runsMerge: vi.fn(async () => ({
      ok: true as const,
      value: { run: makeRun("merging", currentRun?.pieces ?? [], { mergeUnderWay: true }), mergeUnderWay: true },
    })),
    // Minimal session chat mocks for SessionScreen pill test
    sessionControls: async () => false,
    transport: () => "relay",
    reassemblesFragments: async () => false,
    tail: vi.fn(async () => ({ events: [], hasMore: false })),
    listNotes: vi.fn(async () => []),
    markRead: vi.fn(async () => undefined),
    subscribeSession: vi.fn(() => () => undefined),
    subscribeTerminal: vi.fn(() => () => undefined),
    readTerminal: vi.fn(async () => ""),
    respondPermission: vi.fn(async () => ({ answered: true })),
    answerQuestions: vi.fn(async () => ({ answered: true })),
    queueInput: vi.fn(async () => true),
    releaseInput: vi.fn(async () => undefined),
    postNote: vi.fn(async () => ({ sent: true })),
    sendSession: vi.fn(async () => ({ sent: true, queued: false })),
  };

  mocks.app = {
    logs: [],
    hosts: [],
    activeHost: { id: "mac-1", label: "Mac Studio", endpoint: "localhost" },
    connectionStage: "connected",
    connectionAttempt: 0,
    sessions: [
      {
        id: "sess-main",
        title: "PRO-639 Swarm Work",
        project: "raccoon",
        worktree: "feat/pro-639",
        modified: "today",
        tabs: [{ id: "tab-1", harness: "claude", status: "waiting" }],
      },
    ],
    connection: { onEvent: () => () => {}, reportError: vi.fn(), note: vi.fn(), retryNow: vi.fn() },
    retryConnection: vi.fn(),
    refreshSessions: vi.fn(async () => undefined),
    api,
  };

  return api;
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.theme = { name: "Den", palette: themePalette("Den", "dark") };
  mocks.params = { sessionId: "sess-main", tabId: "tab-1", hostId: "mac-1" };
  mocks.push.mockClear();
  mocks.replace.mockClear();
  mocks.back.mockClear();
  mocks.setParams.mockClear();
  mocks.alert.mockClear();
  mocks.swarmListeners.clear();
  mocks.runsListeners.clear();
  mocks.featureListeners.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("PRO-639 swarm-format helpers", () => {
  it("formats initials, model names, message segments, piece statuses, and primary run priority", () => {
    expect(initialsOf("coordinator")).toBe("CO");
    expect(initialsOf("p3-phone-rpc")).toBe("PR");
    expect(shortModelName("claude-opus-4-6")).toBe("Opus 4.6");
    expect(shortModelName("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(parseMessageSegments("@p3-phone-rpc check `rpc.rs` now")).toEqual([
      { kind: "mention", value: "@p3-phone-rpc" },
      { kind: "text", value: " check " },
      { kind: "code", value: "rpc.rs" },
      { kind: "text", value: " now" },
    ]);

    const blockedOnDeps = pieceDisplayMeta(makePiece("P6", "queued"), ["P2"]);
    expect(blockedOnDeps.key).toBe("blocked");
    const needsScope = pieceDisplayMeta(
      makePiece("P2", "blocked", { outside: [{ path: "src-tauri/src/phone/mod.rs" }] }),
      [],
    );
    expect(needsScope.key).toBe("needs_you");

    const rDone = makeRun("done", [], { id: "run-10" });
    const rGate = makeRun("awaitingApproval", [], { id: "run-14" });
    expect(selectPrimarySessionRun([rDone, rGate])?.id).toBe("run-14");

    const swarm = makeSwarm([makeMember("coordinator", "working")]);
    expect(deriveWorkGroups(swarm, swarm.workers)).toHaveLength(3);
    expect(deriveArtifactTimeline(makeBoardMessages()).length).toBeGreaterThanOrEqual(2);
  });
});

describe("PRO-639 Session Header Swarm & Run Pills", () => {
  it("hides pills when swarmOrchestration capability is absent", async () => {
    setupAppMock({ supported: false });
    await render(<SessionScreen />);
    expect(container.querySelector('[data-testid="session-swarm-run-pills"]')).toBeNull();
  });

  it("shows Swarm and Run pills when active and navigates to /swarm/[sessionId] and /run/[runId]", async () => {
    const runGate = makeRun("awaitingApproval", [makePiece("P1", "queued")], { id: "run-14" });
    setupAppMock({ supported: true, runs: [runGate] });
    await render(<SessionScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="session-swarm-pill"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="session-run-pill"]')).not.toBeNull();
    });

    expect(container.textContent).toContain("Team · 4 live");
    expect(container.textContent).toContain("Run #14 · Needs plan approval");

    await clickByTestId("session-swarm-pill");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/swarm/[sessionId]",
      params: { sessionId: "sess-main", swarmId: "swarm-1", hostId: "mac-1" },
    });

    await clickByTestId("session-run-pill");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/run/[runId]",
      params: { runId: "run-14", sessionId: "sess-main", hostId: "mac-1" },
    });
  });

  it("shows calm Swarm · Idle when no workers are working or blocked (only standing-by coordinator)", async () => {
    const idleSwarm = makeSwarm([makeMember("coordinator", "waiting")]);
    setupAppMock({ supported: true, swarm: idleSwarm, runs: [] });
    await render(<SessionScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="session-swarm-pill"]')).not.toBeNull();
    });

    expect(container.textContent).toContain("Team · idle");
    expect(container.textContent).not.toContain("Team · 1 live");
  });
});

describe("PRO-639 Live swarm Screen (/swarm/[sessionId])", () => {
  it("renders capability-gated message when host lacks swarmOrchestration", async () => {
    setupAppMock({ supported: false });
    mocks.params = { sessionId: "sess-main" };
    await render(<SwarmScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-unsupported-state"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("Update TerminalX on this computer");
  });

  it("renders Overview tab with Goal, Work Groups, and Artifact Timeline in Dark and Light Den themes", async () => {
    mocks.theme = { name: "Den", palette: themePalette("Den", "light") };
    setupAppMock({ supported: true });
    mocks.params = { sessionId: "sess-main", swarmId: "swarm-1" };
    await render(<SwarmScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-overview-tab"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("Phase 3 Mobile Parity");
    expect(container.textContent).toContain("Phone RPC & Coalescing");
    expect(container.textContent).toContain("Mobile Data Hooks");
    expect(container.textContent).toContain("Superdesign Boards");
    expect(container.textContent).toContain("Artifact & screenshot timeline");
  });

  it("supports Board @mention composer, cursor pagination Load more, and viewer read-only gating", async () => {
    const api = setupAppMock({ supported: true, scope: "driver", hasMoreBoard: true });
    mocks.params = { sessionId: "sess-main", swarmId: "swarm-1", tab: "board" };
    await render(<SwarmScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-board-msg-46"]')).not.toBeNull();
    });

    // Cursor pagination: Load more pulls seq 49
    await clickByTestId("swarm-board-load-more");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-board-msg-49"]')).not.toBeNull();
    });

    // Quick @mention chip insertion & Reply + Send
    await clickByTestId("swarm-board-reply-48");
    expect(container.querySelector('[data-testid="swarm-composer-reply-context"]')).not.toBeNull();
    await clickByTestId("swarm-mention-chip-coordinator");
    await typeByTestId("swarm-board-composer-input", "@coordinator @p3-mobile-data Ship it!");
    await clickByTestId("swarm-board-send-button");

    await waitFor(() => {
      expect(api.swarmPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          swarmId: "swarm-1",
          text: "@coordinator @p3-mobile-data Ship it!",
          replyToSeq: 48,
        }),
      );
    });

    // Viewer scope hides composer and shows read-only notice
    setupAppMock({ supported: true, scope: "viewer" });
    await render(<SwarmScreen />);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-board-readonly-banner"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="swarm-board-composer-input"]')).toBeNull();
  });

  it("supports Members roster states plus Driver Switch model, Add Worker, and Kill worker sheets", async () => {
    const api = setupAppMock({ supported: true, scope: "driver" });
    mocks.params = { sessionId: "sess-main", swarmId: "swarm-1", tab: "members" };
    await render(<SwarmScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-members-tab"]')).not.toBeNull();
    });

    // All 4 states visible: working, standing by (the desktop's words for one that waits for a message), stopped, killed
    expect(container.textContent).toContain("working");
    expect(container.querySelector('[data-testid="swarm-member-p3-mobile-data"]')?.textContent).toContain("standing by");
    expect(container.querySelector('[data-testid="swarm-member-p3-mobile-data"]')?.textContent).not.toContain("waiting");
    expect(container.textContent).toContain("stopped");
    expect(container.textContent).toContain("killed");

    // Expand worker row -> open Switch model sheet -> switch to Claude Opus 4.6
    const workerBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="swarm-member-p3-mobile-data"] button',
    )!;
    await act(async () => { workerBtn.click(); });
    await clickByTestId("swarm-switch-model-p3-mobile-data");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-switch-model-sheet"]')).not.toBeNull();
    });
    await clickByTestId("swarm-model-option-claude-opus-4-6");
    await clickByTestId("swarm-switch-model-confirm");
    await waitFor(() => {
      expect(api.swarmSwitchModel).toHaveBeenCalledWith({
        swarmId: "swarm-1",
        name: "p3-mobile-data",
        model: "claude-opus-4-6",
      });
    });

    // Add Worker sheet
    await clickByTestId("swarm-header-add-worker");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-add-worker-sheet"]')).not.toBeNull();
    });
    await typeByTestId("swarm-add-worker-name", "p3-e2e-verifier");
    await clickByTestId("swarm-workspace-mode-branch");
    await typeByTestId("swarm-add-worker-model", "gpt-5.4");
    await typeByTestId("swarm-add-worker-brief", "Run mobile smoke checks and report back.");
    await clickByTestId("swarm-add-worker-submit");
    await waitFor(() => {
      expect(api.swarmAddWorker).toHaveBeenCalledWith(
        expect.objectContaining({
          swarmId: "swarm-1",
          name: "p3-e2e-verifier",
          brief: "Run mobile smoke checks and report back.",
          model: "gpt-5.4",
          workspaceMode: "branch",
        }),
      );
    });

    // Kill worker confirmation dialog
    await clickByTestId("swarm-kill-worker-p3-mobile-data");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-kill-worker-dialog"]')).not.toBeNull();
    });
    await clickByTestId("swarm-kill-worker-confirm");
    await waitFor(() => {
      expect(api.swarmKillWorker).toHaveBeenCalledWith({
        swarmId: "swarm-1",
        name: "p3-mobile-data",
      });
    });
  });

  it("supports Graph/DAG view, mention edges, replay scrubber, and tap-to-inspect worker session navigation", async () => {
    setupAppMock({ supported: true, scope: "driver" });
    mocks.params = { sessionId: "sess-main", swarmId: "swarm-1", tab: "graph" };
    await render(<SwarmScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="swarm-graph-tab"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("Phone RPC Wire Contract");
    expect(container.textContent).toContain("Mobile Data Hooks");

    // Tap node and open worker session
    await clickByTestId("swarm-dag-node-t-data");
    await clickByTestId("swarm-graph-open-session");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: {
        sessionId: "sess-p3-mobile-data",
        tabId: "tab-p3-mobile-data",
        hostId: "mac-1",
        title: "@p3-mobile-data",
      },
    });

    // Switch to Mentions sub-mode and step scrubber
    await clickByTestId("swarm-graph-mode-mentions");
    expect(container.textContent).toContain("@coordinator");
    await clickByTestId("swarm-scrubber-prev");
    expect(container.textContent).toContain("Replay");
  });
});

it("says on an agent's row that its chat waits for the person, and only on that one", async () => {
  const api = setupAppMock({ members: [
    makeMember("coordinator", "working"),
    makeMember("p1-asks", "working"),
    makeMember("p2-works", "working"),
    makeMember("p3-gone", "killed"),
    makeMember("p4-studio", "working", { machineTarget: { kind: "machine", hostId: "mach-7f3a" } }),
    makeMember("p5-goes-on", "working"),
  ] });
  // An agent on another machine makes the screen look up that machine's name.
  Object.assign(api, { hasMultiMachineTransfer: vi.fn(async () => false) });
  const chat = (name: string, status: string) => ({ id: `sess-${name}`, title: name, project: "raccoon", worktree: name, modified: "today", tabs: [{ id: `tab-${name}`, harness: "claude", status }] });
  // Cut off, and about to go on by itself: it asks nobody.
  const goesOn = chat("p5-goes-on", "waiting");
  Object.assign(goesOn.tabs[0], { goesOnAt: Date.now() + 60_000 });
  mocks.app.sessions = [...mocks.app.sessions, chat("p1-asks", "waiting"), chat("p2-works", "in_progress"), chat("p3-gone", "waiting"), chat("p4-studio", "waiting"), goesOn];
  mocks.params = { sessionId: "sess-main", swarmId: "swarm-1", tab: "members" };
  await render(<SwarmScreen />);
  await waitFor(() => { expect(container.querySelector('[data-testid="swarm-members-tab"]')).not.toBeNull(); });
  const row = (name: string) => container.querySelector(`[data-testid="swarm-member-${name}"]`)!;
  expect(row("p1-asks").textContent).toContain("Needs you");
  expect(row("p1-asks").querySelector("button")!.getAttribute("aria-label")).toContain("Needs you");
  for (const other of ["p2-works", "p3-gone", "p4-studio", "p5-goes-on"]) expect(row(other).textContent).not.toContain("Needs you");
});

it("says that an agent waits for the person once its time to go on has run out, with no word from the computer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    setupAppMock({});
    mocks.app.sessions = [...mocks.app.sessions, { id: "sess-p1-goes-on", title: "p1", project: "raccoon", worktree: "p1", modified: "today", tabs: [{ id: "tab-p1-goes-on", harness: "claude", status: "waiting", goesOnAt: Date.now() + 60_000 }] }];
    const members = [makeMember("coordinator", "working"), makeMember("p1-goes-on", "working")];
    await render(<SwarmMembersTab members={members} models={[]} canDrive={false} mutating={false} addSheetOpen={false} onOpenAddSheet={vi.fn()} onCloseAddSheet={vi.fn()} onInspectMember={vi.fn()} onSwitchModel={vi.fn()} onAddWorker={vi.fn()} onKillWorker={vi.fn()} />);
    const row = () => container.querySelector('[data-testid="swarm-member-p1-goes-on"]')!.textContent;
    await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
    expect(row()).not.toContain("Needs you");
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(row()).toContain("Needs you");
  } finally { vi.useRealTimers(); }
});

describe("team members on another machine", () => {
  const elsewhere = () => [
    makeMember("coordinator", "working"),
    makeMember("p1-near", "working"),
    makeMember("p2-studio", "working", { machineTarget: { kind: "machine", hostId: "machine:mach-7f3a" } }),
    makeMember("p3-builder", "waiting", { machineTarget: { kind: "ssh", hostId: "mach-91c2", label: "mach-91c2" } }),
    makeMember("p4-cloud", "stopped", { machineTarget: { kind: "cloud-vm", hostId: "vm-55e0", label: "Orders VM" } }),
    makeMember("p5-unknown", "working", { machineTarget: { kind: "machine", hostId: "mach-gone" } }),
  ];
  const withFleet = (read: () => Promise<unknown>) => {
    const api = setupAppMock({ members: elsewhere() });
    const sshFleetList = vi.fn(read);
    Object.assign(api, { hasMultiMachineTransfer: vi.fn(async () => true), sshFleetList });
    return sshFleetList;
  };
  const named = async () => ({ pairedMachines: [{ machineId: "mach-7f3a", name: "Studio" }, { machineId: "mach-91c2", name: "Build box" }], tunnels: [], discoveredHosts: [] });
  const show = async (tab: string) => {
    mocks.params = { sessionId: "sess-main", swarmId: "swarm-1", tab };
    await render(<SwarmScreen />);
    await waitFor(() => { expect(container.querySelector(`[data-testid="swarm-${tab}-tab"]`)).not.toBeNull(); });
  };
  const member = (name: string) => container.querySelector(`[data-testid="swarm-member-${name}"]`)!;

  it("names the machine of each, never by its id, and says nothing for those on this computer", async () => {
    const sshFleetList = withFleet(named);
    await show("members");
    await waitFor(() => { expect(member("p2-studio").textContent).toContain("Machine · Studio"); });
    expect(sshFleetList).toHaveBeenCalledWith({ includeDiscovered: false });
    expect(member("p3-builder").textContent).toContain("SSH · Build box");
    expect(member("p4-cloud").textContent).toContain("Cloud VM · Orders VM");
    expect(member("p2-studio").querySelector("button")!.getAttribute("aria-label")).toContain("Machine · Studio");
    expect(container.querySelector('[data-testid="swarm-place-p5-unknown"]')!.textContent).toBe("Machine");
    for (const near of ["coordinator", "p1-near"]) expect(container.querySelector(`[data-testid="swarm-place-${near}"]`)).toBeNull();
    expect(container.textContent).not.toMatch(/mach-|vm-55e0/);
  });

  it("still says what kind of machine it is when the names cannot be read", async () => {
    withFleet(async () => { throw new Error("offline"); });
    await show("members");
    expect(container.querySelector('[data-testid="swarm-place-p2-studio"]')!.textContent).toBe("Machine");
    expect(container.querySelector('[data-testid="swarm-place-p3-builder"]')!.textContent).toBe("SSH");
    expect(container.textContent).not.toMatch(/mach-/);
  });

  it("shows its messages in place of a chat this computer does not have", async () => {
    withFleet(named);
    await show("members");
    await act(async () => { member("p2-studio").querySelector<HTMLButtonElement>("button")!.click(); });
    await clickByTestId("swarm-inspect-p2-studio");
    expect(mocks.push).not.toHaveBeenCalled();
    await waitFor(() => { expect(container.querySelector('[data-testid="swarm-board-tab"]')).not.toBeNull(); });
  });

  it("says in the graph where the chosen one works, and offers its messages", async () => {
    const api = setupAppMock({ members: [
      makeMember("coordinator", "working"),
      makeMember("p2-studio", "working", { machineTarget: { kind: "machine", hostId: "mach-7f3a" } }),
    ] });
    Object.assign(api, { hasMultiMachineTransfer: vi.fn(async () => true), sshFleetList: vi.fn(named) });
    await show("graph");
    const inspector = () => container.querySelector('[data-testid="swarm-graph-inspector"]')!;
    await waitFor(() => { expect(inspector().textContent).toContain("Machine · Studio"); });
    expect(inspector().textContent).toContain("@p2-studio");
    expect(inspector().textContent).not.toContain("Open session");
    await clickByTestId("swarm-graph-open-session");
    expect(mocks.push).not.toHaveBeenCalled();
    await waitFor(() => { expect(container.querySelector('[data-testid="swarm-board-tab"]')).not.toBeNull(); });
  });
});

describe("PRO-639 Orchestrator run Screen (/run/[runId])", () => {
  it("renders Plan approval gate with pieces, file ownership slices, and Approve / Request changes / Cancel controls", async () => {
    const planRun = makeRun("awaitingApproval", [
      makePiece("P1", "queued", {
        title: "Phone RPC Swarm & Runs",
        tier: "large",
        model: "claude-opus-4-6",
        owns: ["src-tauri/src/phone/rpc.rs", "src-tauri/src/phone/mod.rs"],
      }),
      makePiece("P2", "queued", {
        title: "Mobile Data Hooks",
        dependsOn: ["P1"],
        owns: ["mobile/src/data/use-swarm-runs.ts"],
      }),
    ]);
    const api = setupAppMock({ supported: true, scope: "driver", runDetail: planRun });
    mocks.params = { runId: "run-14", sessionId: "sess-main" };
    await render(<OrchestratorRunScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-plan-approval-view"]')).not.toBeNull();
    });

    expect(container.textContent).toContain("Start this plan?");
    expect(container.textContent).toContain("src-tauri/src/phone/rpc.rs");
    expect(container.textContent).toContain("Depends on P1");
    expect(container.textContent).toContain("large · Opus 4.6");

    // Request changes with feedback
    await clickByTestId("run-request-changes-btn");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-request-changes-sheet"]')).not.toBeNull();
    });
    await typeByTestId("run-request-changes-input", "Split mobile hooks and UI into separate pieces");
    await clickByTestId("run-request-changes-submit");
    await waitFor(() => {
      expect(api.runsRejectPlan).toHaveBeenCalledWith({
        runId: "run-14",
        reason: "Split mobile hooks and UI into separate pieces",
      });
    });

    // Re-render awaitingApproval to verify Approve Plan & Cancel run
    const api2 = setupAppMock({ supported: true, scope: "driver", runDetail: planRun });
    await render(<OrchestratorRunScreen />);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-approve-plan-btn"]')).not.toBeNull();
    });
    await clickByTestId("run-approve-plan-btn");
    await waitFor(() => {
      expect(api2.runsApprovePlan).toHaveBeenCalledWith({ runId: "run-14" });
    });

    const api3 = setupAppMock({ supported: true, scope: "driver", runDetail: planRun });
    await render(<OrchestratorRunScreen />);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-cancel-plan-btn"]')).not.toBeNull();
    });
    await clickByTestId("run-cancel-plan-btn");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-cancel-dialog"]')).not.toBeNull();
    });
    await clickByTestId("run-cancel-confirm-btn");
    await waitFor(() => {
      expect(api3.runsCancel).toHaveBeenCalledWith({ runId: "run-14" });
    });
  });

  it("renders Live Piece Steering with all status badges, worker transcript link, and Retry/Send back/Take over/Widen scope/Merge controls", async () => {
    const liveRun = makeRun("needsYou", [
      makePiece("P0", "done", { title: "Wire Contract Types" }),
      makePiece("P1", "verifying", { title: "Phone RPC Swarm" }),
      makePiece("P2", "blocked", {
        title: "Automations & Residents RPC",
        outside: [{ path: "src-tauri/src/phone/mod.rs" }],
      }),
      makePiece("P3", "running", { title: "Mobile Data Hooks" }),
      makePiece("P5", "failed", { title: "Push Notification Routing", note: "vitest exit 1" }),
      makePiece("P6", "queued", { title: "E2E Smoke Checks", dependsOn: ["P2"] }),
      makePiece("P7", "queued", { title: "Release Notes", queuedFor: "runLimit" }),
    ]);
    const api = setupAppMock({ supported: true, scope: "driver", runDetail: liveRun });
    mocks.params = { runId: "run-14", sessionId: "sess-main" };
    await render(<OrchestratorRunScreen />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-piece-steering-view"]')).not.toBeNull();
    });

    // Verify all 7 status badges render
    expect(container.textContent).toContain("Needs you");
    expect(container.textContent).toContain("active");
    expect(container.textContent).toContain("review");
    expect(container.textContent).toContain("failed");
    expect(container.textContent).toContain("blocked");
    expect(container.textContent).toContain("queued");
    expect(container.textContent).toContain("done");

    // Tap to open worker transcript
    await clickByTestId("run-piece-transcript-P2");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: { sessionId: "worker-sess-P2", tabId: "worker-tab-P2", hostId: "mac-1" },
    });

    // Widen scope (pre-populated with outside path)
    await clickByTestId("run-piece-widen-P2");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-widen-scope-sheet"]')).not.toBeNull();
    });
    await clickByTestId("run-widen-scope-submit");
    await waitFor(() => {
      expect(api.runsWidenScope).toHaveBeenCalledWith({
        runId: "run-14",
        pieceId: "P2",
        own: ["src-tauri/src/phone/mod.rs"],
      });
    });

    // Send back with feedback
    await clickByTestId("run-piece-sendback-P2");
    await waitFor(() => {
      expect(container.querySelector('[data-testid="run-sendback-sheet"]')).not.toBeNull();
    });
    await typeByTestId("run-sendback-input", "Keep phone/mod.rs untouched and export via phase3.rs");
    await clickByTestId("run-sendback-submit");
    await waitFor(() => {
      expect(api.runsSendBackPiece).toHaveBeenCalledWith({
        runId: "run-14",
        pieceId: "P2",
        note: "Keep phone/mod.rs untouched and export via phase3.rs",
      });
    });

    // Take over & Retry
    await clickByTestId("run-piece-takeover-P2");
    await waitFor(() => {
      expect(api.runsTakeOverPiece).toHaveBeenCalledWith({ runId: "run-14", pieceId: "P2" });
    });

    await clickByTestId("run-piece-retry-P2");
    await waitFor(() => {
      expect(api.runsRetryPiece).toHaveBeenCalledWith({ runId: "run-14", pieceId: "P2", note: undefined });
    });

    // Merge verified pieces
    await clickByTestId("run-merge-pieces-btn");
    await waitFor(() => {
      expect(api.runsMerge).toHaveBeenCalledWith({ runId: "run-14", skip: undefined, recheck: undefined });
    });
  });
});
