// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudApiError, type CloudOrgSchedule, type CloudOrgScheduleRun } from "@mobile/cloud/api";
import type {
  AutomationRun,
  DeviceScope,
  ResidentPersonaView,
  SanitizedAutomation,
} from "@mobile/data/host-api";
import { themePalette } from "@mobile/ui/theme";
import { defaultSettings } from "@mobile/notifications/model";
import {
  formatDuration,
  formatNextRun,
  formatRelativeTime,
  orgRoleCanManage,
  presetToCronPreview,
  runStatusMeta,
  summarizeResident,
  triggerBadgeMeta,
} from "@mobile/components/automations/automation-format";
import { normalizeLocalAutomation, normalizeOrgSchedule } from "@mobile/data/use-automations";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  app: {} as any,
  cloudCatalog: null as any,
  cloudSnapshot: {
    organizations: [] as any[],
    loading: false,
    error: null as string | null,
    refreshedAt: null as number | null,
    saved: false,
    titles: {} as Record<string, string>,
    deletesOrganizations: false,
  },
  theme: { name: "Den" as const, palette: {} as any, setName: vi.fn() },
  params: {} as Record<string, string | undefined>,
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  alert: vi.fn(),
  notifications: null as any,
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.cloudCatalog,
  useCatalogSnapshot: () => mocks.cloudSnapshot,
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
    }),
    // As the real one on a screen in front: again for each new callback, after the last one's clean-up.
    useFocusEffect: (cb: () => void | (() => void)) => {
      useEffect(() => cb(), [cb]);
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-pro640-test" }));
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
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, testID }: any) => (
    <button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
  Card: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
  EmptyState: ({ title, detail, busy, action }: any) => (
    <div data-busy={busy ? "true" : undefined}>
      <span>{title}</span>
      <span>{detail}</span>
      {action}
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
  return {
    View,
    ScrollView: View,
    KeyboardAvoidingView: View,
    Modal: ({ visible, children }: any) => (visible ? <div data-testid="modal-root">{children}</div> : null),
    RefreshControl: () => null,
    Text: ({ children, testID }: any) => <span data-testid={testID}>{children}</span>,
    TextInput: ({ testID, accessibilityLabel, value, onChangeText, placeholder, editable = true }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        value={value ?? ""}
        placeholder={placeholder}
        disabled={!editable}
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
    Platform: { OS: "ios" },
    Alert: { alert: mocks.alert },
    useColorScheme: () => "dark",
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFill: {},
    },
  };
});

import AutomationsListScreen from "../app/automations/index";
import AutomationDetailScreen from "../app/automations/[automationId]";
import AutomationEditScreen from "../app/automations/edit";
import SettingsScreen from "../app/(tabs)/settings";

const sampleLocal = (overrides: Partial<SanitizedAutomation> = {}): SanitizedAutomation => ({
  id: "loc-linear",
  name: "Linear triage and fix",
  enabled: true,
  projectId: "proj-1",
  projectName: "raccoon",
  isDuty: false,
  harness: "claude",
  model: "claude-sonnet-4-6",
  mode: "auto",
  prompt: "Reproduce {{issue.identifier}} in a clean worktree and fix root cause.",
  workspace: "newWorktree",
  reuseSession: false,
  archiveOnComplete: true,
  keepLatestRunVisible: true,
  schedule: {
    kind: "preset",
    preset: "weekdays",
    hour: 9,
    minute: 0,
    weekdays: [],
    timezone: "UTC",
    dtstart: "2026-12-11T09:00:00Z",
  },
  precheck: { command: "./scripts/check-new-triage.sh --quiet", timeoutSeconds: 30 },
  missedRunGraceMinutes: 15,
  runTimeoutMinutes: 20,
  nextRunAt: new Date(Date.now() + 8 * 60_000).toISOString(),
  lastRunAt: new Date(Date.now() - 24 * 60_000).toISOString(),
  lastOutcome: "completed",
  eventTrigger: {
    source: {
      kind: "linearIssue",
      teamId: "team-1",
      teamName: "Procyonlabs",
      labels: ["bug"],
      report: { comment: true, moveToStateName: "In Review", commentOnFailure: true },
    },
    pollIntervalMinutes: 10,
    maxRunsPerTick: 2,
    maxRunsPerDay: 48,
  },
  created: "2026-12-01T00:00:00Z",
  modified: "2026-12-11T10:00:00Z",
  ...overrides,
});

const sampleOrg = (overrides: Partial<CloudOrgSchedule> = {}): CloudOrgSchedule => ({
  id: "org-sched-1",
  updatedAt: 1700000000000,
  workspaceId: "ws-1",
  name: "Nightly Dependency Audit",
  createdBy: "usr-1",
  agent: "codex",
  model: "gpt-5.4",
  mode: "acceptEdits",
  promptBytes: 128,
  schedule: { preset: "daily", hour: 2, minute: 0, weekdays: [], timezone: "UTC" },
  workspaceMode: "existing",
  archiveOnPrMerge: false,
  missedRunPolicy: "skip",
  completionPolicy: "suspend",
  maxRunMinutes: 60,
  state: "active",
  nextRunAt: Date.now() + 3 * 3600_000,
  lastRunAt: Date.now() - 7 * 3600_000,
  lastRun: {
    id: "org-run-1",
    scheduledFor: Date.now() - 7 * 3600_000,
    trigger: "schedule",
    state: "completed",
    sessionId: "sess-org-1",
    tabId: "tab-org-1",
    startedAt: Date.now() - 7 * 3600_000,
    finishedAt: Date.now() - 7 * 3600_000 + 185_000,
  },
  ...overrides,
});

const sampleResident = (overrides: Partial<ResidentPersonaView> = {}): ResidentPersonaView => ({
  id: "res-shepherd",
  name: "Release shepherd",
  role: "Tracks release branches and CI health",
  model: "claude-sonnet-4-6",
  enabled: true,
  sessionGeneration: 2,
  habits: [
    {
      id: "h-1",
      name: "Morning check",
      cronExpression: "0 9 * * 1-5",
      timezone: "UTC",
      prompt: "Check release branch",
      enabled: true,
      quietIfNothingToReport: true,
      lastRunAt: null,
    },
  ],
  heartbeat: {
    enabled: true,
    intervalMinutes: 30,
    missedBeatGraceMinutes: 5,
    maxBackoffMinutes: 240,
    quietStreak: 0,
    lastBeatAt: null,
    lastActivityAt: null,
    recentReports: [],
  },
  heartbeatStatus: { kind: "scheduled", nextBeatAt: "2026-12-12T10:30:00Z", effectiveIntervalMinutes: 30 },
  nextHabits: [],
  operatorScope: {
    enabled: true,
    allowedTools: ["read_file"],
    allowedRepoPaths: ["src/"],
    denyDestructive: true,
    maxConcurrentSessions: 2,
  },
  rotationPolicy: {
    thresholdRatio: 0.8,
    keepRecentExchanges: 2,
    maxEarlierExchanges: 10,
    maxHandoffChars: 12000,
  },
  activeSessions: 1,
  ...overrides,
});

const sampleRuns: AutomationRun[] = [
  {
    runId: "run-142",
    runNumber: 142,
    automationId: "loc-linear",
    trigger: "linearIssue",
    startedAt: "2026-12-12T03:00:00Z",
    endedAt: null,
    status: "running",
    sessionId: "sess-142",
    tabId: "tab-142",
    issue: { provider: "linear", id: "i1", identifier: "PRO-644", title: "Fix sync", url: "https://linear.app" },
    repeatCount: 0,
  },
  {
    runId: "run-141",
    runNumber: 141,
    automationId: "loc-linear",
    trigger: "manual",
    startedAt: "2026-12-12T01:00:00Z",
    endedAt: "2026-12-12T01:04:18Z",
    status: "completed",
    sessionId: "sess-141",
    tabId: "tab-141",
    changedFiles: 3,
    issue: { provider: "linear", id: "i2", identifier: "PRO-641", title: "Artifacts", url: "https://linear.app" },
    repeatCount: 0,
  },
  {
    runId: "run-140",
    runNumber: 140,
    automationId: "loc-linear",
    trigger: "scheduled",
    startedAt: "2026-12-11T23:00:00Z",
    endedAt: "2026-12-11T23:00:00Z",
    status: "skippedPrecheck",
    precheck: { exitCode: 0, stdoutTail: "", stderrTail: "", truncated: false, timedOut: false, durationMs: 400 },
    repeatCount: 0,
  },
  {
    runId: "run-139",
    runNumber: 139,
    automationId: "loc-linear",
    trigger: "linearIssue",
    startedAt: "2026-12-11T12:00:00Z",
    endedAt: "2026-12-11T12:02:00Z",
    status: "failed",
    sessionId: "sess-139",
    error: "Vitest failed (exit 1)",
    repeatCount: 0,
  },
];

function makeHostApiMocks(opts: {
  supported?: boolean;
  scope?: DeviceScope;
  automations?: SanitizedAutomation[];
  residents?: ResidentPersonaView[];
  runs?: AutomationRun[];
  failList?: boolean;
} = {}) {
  const {
    supported = true,
    scope = "driver",
    automations = [sampleLocal()],
    residents = [sampleResident()],
    runs = sampleRuns,
    failList = false,
  } = opts;

  return {
    features: vi.fn(async () => ({ macSettings: 1, ...(supported ? { automations: 1 } : {}) })),
    onFeaturesChanged: vi.fn(() => () => {}),
    onSettingsChanged: vi.fn(() => () => {}),
    macSettings: vi.fn(async () => ({ nativeCodex: false })),
    setNativeCodex: vi.fn(),
    hasAutomations: vi.fn(async () => supported),
    deviceScope: vi.fn(async () => scope),
    newSessionOptions: vi.fn(async () => ({
      projects: [{ id: "proj-1", name: "raccoon", git: true, lastUsed: true }],
      agents: [
        { id: "claude", name: "Claude", available: true, installHint: "", effort: true, permissionModes: true, models: [] },
        { id: "codex", name: "Codex", available: true, installHint: "", effort: true, permissionModes: true, models: [] },
      ],
      modes: [{ id: "auto", label: "Auto" }],
      defaultMode: "auto",
      nativeCodex: true,
      defaultAgent: "claude",
      defaultModel: "claude-sonnet-4-6",
    })),
    automationsList: vi.fn(async () => {
      if (failList) throw new Error("GitHub CLI token expired (HTTP 401)");
      return { automations };
    }),
    automationsGet: vi.fn(async ({ id }: { id: string }) => ({
      automation: automations.find((a) => a.id === id) ?? automations[0]!,
    })),
    automationsRuns: vi.fn(async () => ({ automationId: automations[0]?.id ?? "loc-1", runs })),
    automationsSetEnabled: vi.fn(async ({ id, enabled }: { id: string; enabled: boolean }) => ({
      ok: true as const,
      value: { automation: { ...(automations.find((a) => a.id === id) ?? sampleLocal()), id, enabled } },
    })),
    automationsRunNow: vi.fn(async ({ id }: { id: string }) => ({
      ok: true as const,
      value: {
        run: {
          runId: "run-now-1",
          runNumber: 143,
          automationId: id,
          trigger: "manual" as const,
          startedAt: new Date().toISOString(),
          status: "running" as const,
          sessionId: "sess-143",
          repeatCount: 0,
        },
      },
    })),
    automationsDelete: vi.fn(async ({ id }: { id: string }) => ({
      ok: true as const,
      value: { id, deleted: true as const },
    })),
    automationsCreate: vi.fn(async ({ input }: any) => ({
      ok: true as const,
      value: {
        automation: sampleLocal({
          id: "loc-created",
          name: input.name,
          prompt: input.prompt,
          harness: input.harness,
          model: input.model ?? "",
          schedule: input.schedule,
          precheck: input.precheck ?? null,
          runTimeoutMinutes: input.runTimeoutMinutes ?? null,
          missedRunGraceMinutes: input.missedRunGraceMinutes ?? 0,
        }),
      },
    })),
    automationsUpdate: vi.fn(async ({ id, input }: any) => ({
      ok: true as const,
      value: {
        automation: sampleLocal({
          id,
          name: input.name,
          prompt: input.prompt,
          precheck: input.precheck ?? null,
        }),
      },
    })),
    residentsList: vi.fn(async () => ({ residents })),
    residentsSetEnabled: vi.fn(async ({ id, enabled }: { id: string; enabled: boolean }) => ({
      ok: true as const,
      value: { resident: { ...(residents.find((r) => r.id === id) ?? sampleResident()), id, enabled } },
    })),
    residentsUpdate: vi.fn(async (params: any) => ({
      ok: true as const,
      value: {
        resident: {
          ...(residents.find((r) => r.id === params.id) ?? sampleResident()),
          ...params,
        },
      },
    })),
  };
}

function makeCloudApiMocks(opts: {
  managesOrg?: boolean;
  schedules?: CloudOrgSchedule[];
  runs?: CloudOrgScheduleRun[];
  failList?: boolean;
} = {}) {
  const {
    managesOrg = true,
    schedules = [sampleOrg()],
    runs = [sampleOrg().lastRun!],
    failList = false,
  } = opts;

  return {
    accountDeletion: vi.fn(async () => ({ notice: null, deletion: null })),
    acknowledgeAccountDeletionNotice: vi.fn(async () => undefined),
    managesOrgSchedules: vi.fn(() => managesOrg),
    listOrgSchedules: vi.fn(async () => {
      if (failList) throw new Error("Cloud schedules unreachable");
      return schedules;
    }),
    setOrgScheduleEnabled: vi.fn(async (_orgId: string, id: string, enabled: boolean) => ({
      ...(schedules.find((s) => s.id === id) ?? sampleOrg()),
      id,
      state: enabled ? "active" : "paused",
      pausedReason: enabled ? null : "by-user",
    })),
    runOrgScheduleNow: vi.fn(async () => ({
      run: {
        id: "org-run-now",
        scheduledFor: Date.now(),
        trigger: "manual",
        state: "queued",
      },
      duplicate: false,
    })),
    deleteOrgSchedule: vi.fn(async () => undefined),
    listOrgScheduleRuns: vi.fn(async () => runs),
    readOrgScheduleForEdit: vi.fn(async (_orgId: string, id: string) => ({
      schedule: schedules.find((s) => s.id === id) ?? sampleOrg({ id, updatedAt: 1700000000000 }),
      prompt: "Existing cloud prompt",
    })),
    createOrgSchedule: vi.fn(async (_orgId: string, input: any) =>
      sampleOrg({
        id: "org-sched-created",
        name: input.name,
        workspaceId: input.workspaceId,
        agent: input.agent,
      }),
    ),
    updateOrgSchedule: vi.fn(async (_orgId: string, id: string, patch: any) =>
      sampleOrg({
        id,
        name: patch.name ?? "Updated Org Schedule",
      }),
    ),
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PRO-640 automation formatting helpers", () => {
  it("resolves all trigger badge kinds, run status buckets, durations, cron preview, and resident summaries", () => {
    const cronAuto = normalizeLocalAutomation(
      sampleLocal({
        eventTrigger: null,
        issueTrigger: null,
        schedule: { kind: "cron", cron: "0 9 * * 1-5", weekdays: [], timezone: "UTC", dtstart: "2026-12-01T00:00:00Z" },
      }),
    );
    expect(triggerBadgeMeta(cronAuto)).toMatchObject({ label: "Cron · 0 9 * * 1-5", icon: "cron" });

    const ghIssueAuto = normalizeLocalAutomation(
      sampleLocal({
        eventTrigger: null,
        issueTrigger: {
          provider: "github",
          repo: "procyon/raccoon",
          query: "label:repro",
          pollIntervalMinutes: 15,
          maxRunsPerTick: 1,
          runOnExisting: false,
          report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } },
        },
      }),
    );
    expect(triggerBadgeMeta(ghIssueAuto)).toMatchObject({ label: "GitHub issue", detail: "label:repro", icon: "githubIssue" });

    const ghPrAuto = normalizeLocalAutomation(
      sampleLocal({
        eventTrigger: {
          source: { kind: "githubPullRequest", repo: "procyon/raccoon", events: ["opened", "checkFailed"], labels: [] },
          pollIntervalMinutes: 5,
          maxRunsPerTick: 2,
        },
      }),
    );
    expect(triggerBadgeMeta(ghPrAuto)).toMatchObject({ label: "GitHub PR", detail: "Opened · Check failed", icon: "githubPr" });

    const linearAuto = normalizeLocalAutomation(sampleLocal());
    expect(triggerBadgeMeta(linearAuto)).toMatchObject({ label: "Linear issue", detail: "Procyonlabs · bug", icon: "linearIssue" });

    const orgAuto = normalizeOrgSchedule(sampleOrg(), "org-1");
    expect(triggerBadgeMeta(orgAuto)).toMatchObject({ icon: "schedule", tone: "accent" });

    expect(runStatusMeta("completed")).toMatchObject({ label: "Completed", bucket: "ok" });
    expect(runStatusMeta("failed")).toMatchObject({ label: "Failed", bucket: "failed" });
    expect(runStatusMeta("skippedPrecheck")).toMatchObject({ label: "Nothing new", bucket: "skipped" });
    expect(runStatusMeta("running")).toMatchObject({ label: "Running", bucket: "running" });
    expect(runStatusMeta("timedOut")).toMatchObject({ label: "Timed out", bucket: "failed" });

    expect(formatDuration("2026-12-12T01:00:00Z", "2026-12-12T01:04:18Z")).toBe("4m 18s");
    expect(formatRelativeTime("2026-12-12T02:00:00Z", Date.parse("2026-12-12T03:00:00Z"))).toBe("1h ago");
    expect(formatNextRun("2026-12-12T03:12:00Z", Date.parse("2026-12-12T03:00:00Z"))).toBe("Next in 12m");
    expect(presetToCronPreview("weekdays", 9, 0, [])).toBe("0 9 * * 1-5");
    expect(presetToCronPreview("weekly", 8, 30, ["MON", "FRI"])).toBe("30 8 * * MON,FRI");
    expect(orgRoleCanManage("owner")).toBe(true);
    expect(orgRoleCanManage("admin")).toBe(true);
    expect(orgRoleCanManage("member")).toBe(false);
    expect(summarizeResident(sampleResident())).toMatchObject({ statusLabel: "Active", tone: "success" });
  });
});

describe("PRO-640 Automations & Resident Personas UI", () => {
  let container: HTMLDivElement;

  /** An item of the list's menu, the "…" in its header. */
  const pick = async (id: string) => {
    for (const testID of ["automations-menu", id]) {
      await act(async () => { (container.querySelector(`[data-testid='${testID}']`) as HTMLButtonElement).click(); });
    }
  };
  let root: Root;

  const render = async (node: ReactNode) => {
    await act(async () => {
      root.render(node);
    });
  };

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.push.mockReset();
    mocks.replace.mockReset();
    mocks.back.mockReset();
    mocks.alert.mockReset();
    mocks.params = {};
    mocks.theme = { name: "Den", palette: themePalette("Den", "dark"), setName: vi.fn() };
    mocks.notifications = { ...defaultSettings(), allow: true };

    const hostApi = makeHostApiMocks();
    const cloudApi = makeCloudApiMocks();
    mocks.app = {
      session: { user: { userId: "u-1", displayName: "Paresh", email: "paresh@procyonlabs.io" } },
      activeHost: { id: "studio", label: "Mac Studio", customName: "Mac Studio", hostName: "Mac Studio" },
      hosts: [{ id: "studio", label: "Mac Studio", customName: "Mac Studio", hostName: "Mac Studio" }],
      connectionStage: "connected",
      api: hostApi,
    };
    mocks.cloudCatalog = { api: cloudApi };
    mocks.cloudSnapshot = {
      organizations: [
        {
          organization: { orgId: "org-1", name: "Procyonlabs", role: "owner", isPersonal: false },
          workspaces: [{ workspace: { id: "ws-1", orgId: "org-1", name: "cloud-prod", state: "running" } }],
          error: null,
          loaded: true,
        },
      ],
      loading: false,
      error: null,
      refreshedAt: Date.now(),
      saved: false,
      titles: {},
      deletesOrganizations: false,
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders list screen with All/Local/Organization filters, trigger badges, toggles, and Resident Personas edit sheet (Dark & Light Den)", async () => {
    const cronAuto = sampleLocal({
      id: "loc-cron",
      name: "Morning Sentry Digest",
      eventTrigger: null,
      schedule: { kind: "cron", cron: "0 9 * * 1-5", weekdays: [], timezone: "UTC", dtstart: "2026-12-01T00:00:00Z" },
      lastOutcome: "skippedPrecheck",
    });
    const ghIssueAuto = sampleLocal({
      id: "loc-gh-issue",
      name: "Bug Repro Verifier",
      eventTrigger: null,
      issueTrigger: {
        provider: "github",
        repo: "procyon/raccoon",
        query: "label:repro",
        pollIntervalMinutes: 15,
        maxRunsPerTick: 1,
        runOnExisting: false,
        report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } },
      },
      lastOutcome: "failed",
    });
    const ghPrAuto = sampleLocal({
      id: "loc-gh-pr",
      name: "PR Review & CI Triage",
      eventTrigger: {
        source: { kind: "githubPullRequest", repo: "procyon/raccoon", events: ["checkFailed", "opened"], labels: [] },
        pollIntervalMinutes: 5,
        maxRunsPerTick: 2,
      },
    });
    mocks.app.api = makeHostApiMocks({
      automations: [sampleLocal(), cronAuto, ghIssueAuto, ghPrAuto],
      residents: [sampleResident()],
    });

    await render(<AutomationsListScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='automation-row-loc-linear']")).not.toBeNull();
      expect(container.querySelector("[data-testid='automation-row-org-sched-1']")).not.toBeNull();
    });

    // Verify all trigger badge kinds render
    expect(container.textContent).toContain("Linear issue");
    expect(container.textContent).toContain("Cron · 0 9 * * 1-5");
    expect(container.textContent).toContain("GitHub issue");
    expect(container.textContent).toContain("GitHub PR");
    expect(container.textContent).toContain("Schedule · Daily at 02:00");

    // What failed last time is first, whichever runs next.
    const order = () => [...container.querySelectorAll("[data-testid^='automation-row-']")].map((item) => item.getAttribute("data-testid"));
    expect(order()[0]).toBe("automation-row-loc-gh-issue");
    expect(container.textContent).toContain("Failed last time");

    // Scope filter: Organization only hides local rows & Resident Personas
    await pick("scope-filter-organization");
    expect(container.querySelector("[data-testid='automation-row-org-sched-1']")).not.toBeNull();
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).toBeNull();
    expect(container.querySelector("[data-testid='resident-personas-section']")).toBeNull();

    // Scope filter: Local shows local rows & Resident Personas
    await pick("scope-filter-local");
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).not.toBeNull();
    expect(container.querySelector("[data-testid='automation-row-org-sched-1']")).toBeNull();
    expect(container.querySelector("[data-testid='resident-personas-section']")).not.toBeNull();
    expect(container.textContent).toContain("Release shepherd");
    expect(container.textContent).toContain("1 active session");

    // Toggle local automation switch
    const toggle = container.querySelector("[data-testid='automation-switch-loc-linear']") as HTMLInputElement;
    await act(async () => {
      toggle.click();
    });
    expect(mocks.app.api.automationsSetEnabled).toHaveBeenCalledWith({ id: "loc-linear", enabled: false });

    // Toggle Resident Persona switch
    const resSwitch = container.querySelector("[data-testid='resident-switch-res-shepherd']") as HTMLInputElement;
    await act(async () => {
      resSwitch.click();
    });
    expect(mocks.app.api.residentsSetEnabled).toHaveBeenCalledWith({ id: "res-shepherd", enabled: false });

    // Open Resident Persona edit sheet (Driver) and save changes
    await act(async () => {
      (container.querySelector("[data-testid='resident-open-res-shepherd']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='resident-edit-sheet']")).not.toBeNull();

    const nameInput = container.querySelector("[data-testid='resident-name-input']") as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, "Release Captain");
    });
    await act(async () => {
      (container.querySelector("[data-testid='resident-save-button']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.residentsUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "res-shepherd", name: "Release Captain" }),
    );

    // New automation CTA navigates to /automations/edit
    await act(async () => {
      (container.querySelector("[data-testid='new-automation-button']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/automations/edit" }),
    );

    // Light Den theme renders cleanly without errors
    mocks.theme.palette = themePalette("Den", "light");
    await render(<AutomationsListScreen />);
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).not.toBeNull();
  });

  it("keeps Organization schedules manageable with informative offline banner when local Mac is offline", async () => {
    mocks.app.connectionStage = "disconnected";
    await render(<AutomationsListScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='offline-local-banner']")).not.toBeNull();
      expect(container.querySelector("[data-testid='automation-row-org-sched-1']")).not.toBeNull();
    });

    expect(container.textContent).toContain("Mac Studio is offline");
    expect(container.textContent).toContain("What the organization runs is in the cloud and is still here.");

    const orgSwitch = container.querySelector("[data-testid='automation-switch-org-sched-1']") as HTMLInputElement;
    expect(orgSwitch.disabled).toBe(false);
    await act(async () => {
      orgSwitch.click();
    });
    expect(mocks.cloudCatalog.api.setOrgScheduleEnabled).toHaveBeenCalledWith("org-1", "org-sched-1", false);
  });

  it("gates local controls on Viewer devices and renders clean empty & error states", async () => {
    mocks.app.api = makeHostApiMocks({ scope: "viewer", automations: [sampleLocal()], residents: [sampleResident()] });
    mocks.cloudCatalog = null;
    mocks.cloudSnapshot.organizations = [];

    await render(<AutomationsListScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='automations-viewer-notice']")).not.toBeNull();
    });

    expect((container.querySelector("[data-testid='automation-switch-loc-linear']") as HTMLInputElement).disabled).toBe(true);
    expect((container.querySelector("[data-testid='resident-switch-res-shepherd']") as HTMLInputElement).disabled).toBe(true);

    // Error state
    mocks.app.api = makeHostApiMocks({ failList: true });
    await render(<AutomationsListScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='automations-error-card']")).not.toBeNull();
    });
    expect(container.textContent).toContain("HTTP 401");

    // Empty state
    mocks.app.api = makeHostApiMocks({ automations: [], residents: [] });
    await render(<AutomationsListScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='automations-empty-state']")).not.toBeNull();
    });
    expect(container.textContent).toContain("No automations yet");
  });

  it("renders Detail screen with policy pills, prompt/precheck, Run now, Delete confirmation, and tap-to-open Run History", async () => {
    mocks.params = { automationId: "loc-linear", source: "local" };
    await render(<AutomationDetailScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='automation-detail-card']")).not.toBeNull();
      expect(container.querySelector("[data-testid='run-row-run-141']")).not.toBeNull();
    });

    expect(container.textContent).toContain("Linear triage and fix");
    expect(container.textContent).toContain("./scripts/check-new-triage.sh --quiet");
    expect(container.textContent).toContain("Stops after 20 min");
    expect(container.textContent).toContain("Up to 15 min late");
    expect(container.textContent).toContain("Running");
    expect(container.textContent).toContain("Completed");
    expect(container.textContent).toContain("Nothing new");
    expect(container.textContent).toContain("Failed");
    expect(container.textContent).toContain("4m 18s");
    expect(
      [...container.querySelectorAll("[data-testid^='run-row-']")].map((row) =>
        row.getAttribute("data-testid"),
      ),
    ).toEqual(["run-row-run-142", "run-row-run-141", "run-row-run-140", "run-row-run-139"]);

    // Tap run with sessionId -> navigates to /session/[sessionId]
    await act(async () => {
      (container.querySelector("[data-testid='run-row-run-141']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/session/[sessionId]",
      params: { sessionId: "sess-141", tabId: "tab-141" },
    });

    // Run without sessionId (precheck skipped) is not a button
    expect(container.querySelector("[data-testid='run-row-run-140']")?.tagName).toBe("DIV");

    // Driver Run now button
    await act(async () => {
      (container.querySelector("[data-testid='detail-run-now-button']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.automationsRunNow).toHaveBeenCalledWith({ id: "loc-linear" });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='run-row-run-now-1']")).not.toBeNull();
    });

    // Edit button navigates to /automations/edit?id=loc-linear
    await act(async () => {
      (container.querySelector("[data-testid='detail-edit-button']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: "/automations/edit",
        params: expect.objectContaining({ id: "loc-linear", source: "local" }),
      }),
    );

    // Delete with confirmation
    await act(async () => {
      (container.querySelector("[data-testid='detail-delete-button']") as HTMLButtonElement).click();
    });
    expect(mocks.alert).toHaveBeenCalledWith(
      'Delete "Linear triage and fix"?',
      expect.any(String),
      expect.any(Array),
    );
    const buttons = mocks.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
    await act(async () => {
      buttons.find((b) => b.text === "Delete")?.onPress?.();
    });
    expect(mocks.app.api.automationsDelete).toHaveBeenCalledWith({ id: "loc-linear" });
    expect(mocks.back).toHaveBeenCalled();
  });

  it("orders automation run history newest first even when an older host sends ascending runs", async () => {
    mocks.app.api = makeHostApiMocks({
      automations: [sampleLocal()],
      runs: [...sampleRuns].reverse(),
    });
    mocks.params = { automationId: "loc-linear", source: "local" };

    await render(<AutomationDetailScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='run-row-run-142']")).not.toBeNull();
    });

    expect(
      [...container.querySelectorAll("[data-testid^='run-row-']")].map((row) =>
        row.getAttribute("data-testid"),
      ),
    ).toEqual(["run-row-run-142", "run-row-run-141", "run-row-run-140", "run-row-run-139"]);
  });

  it("creates Local (Cron/Event) and Organization automations and edits existing automations in Edit form", async () => {
    mocks.params = { scope: "local" };
    await render(<AutomationEditScreen />);

    await waitFor(() => {
      expect(container.querySelector("[data-testid='edit-name-input']")).not.toBeNull();
    });

    // Fill local automation with Cron + precheck + timeout/grace
    await act(async () => {
      setInputValue(container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement, "Morning Digest");
      (container.querySelector("[data-testid='edit-trigger-cron']") as HTMLButtonElement).click();
    });
    await act(async () => {
      setInputValue(container.querySelector("[data-testid='edit-cron-input']") as HTMLInputElement, "30 8 * * 1-5");
      setInputValue(container.querySelector("[data-testid='edit-prompt-input']") as HTMLInputElement, "Summarize overnight errors");
      setInputValue(container.querySelector("[data-testid='edit-precheck-input']") as HTMLInputElement, "./scripts/has-errors.sh");
      (container.querySelector("[data-testid='edit-timeout-30']") as HTMLButtonElement).click();
      (container.querySelector("[data-testid='edit-grace-30']") as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-save-button']") as HTMLButtonElement).click();
    });

    expect(mocks.app.api.automationsCreate).toHaveBeenCalledWith({
      input: expect.objectContaining({
        name: "Morning Digest",
        prompt: "Summarize overnight errors",
        schedule: expect.objectContaining({ kind: "cron", cron: "30 8 * * 1-5" }),
        precheck: { command: "./scripts/has-errors.sh", timeoutSeconds: 30 },
        runTimeoutMinutes: 30,
        missedRunGraceMinutes: 30,
      }),
    });
    expect(mocks.replace).toHaveBeenCalledWith({
      pathname: "/automations/[automationId]",
      params: { automationId: "loc-created", source: "local" },
    });

    // Create Organization schedule (fresh mount)
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    mocks.replace.mockReset();
    mocks.params = { scope: "organization", orgId: "org-1" };
    await render(<AutomationEditScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='edit-scope-organization']")).not.toBeNull();
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-scope-organization']") as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-preset-daily']") as HTMLButtonElement).click();
      setInputValue(container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement, "Cloud Nightly");
      setInputValue(container.querySelector("[data-testid='edit-prompt-input']") as HTMLInputElement, "Audit dependencies");
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-save-button']") as HTMLButtonElement).click();
    });
    expect(mocks.cloudCatalog.api.createOrgSchedule).toHaveBeenCalledWith(
      "org-1",
      expect.objectContaining({
        workspaceId: "ws-1",
        name: "Cloud Nightly",
        prompt: "Audit dependencies",
        confirmProviderSpend: true,
      }),
    );

    // Edit existing local automation (fresh mount)
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    mocks.params = { id: "loc-linear", source: "local" };
    await render(<AutomationEditScreen />);
    await waitFor(() => {
      expect((container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement).value).toBe(
        "Linear triage and fix",
      );
    });
    await act(async () => {
      setInputValue(
        container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement,
        "Linear Triage v2",
      );
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-save-button']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.automationsUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "loc-linear",
        input: expect.objectContaining({ name: "Linear Triage v2" }),
      }),
    );
  });

  it("shows the Automations entry row in Settings when local or org automations are supported and hides it otherwise", async () => {
    // Supported via local host
    await render(<SettingsScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='settings-automations-row']")).not.toBeNull();
    });
    expect(container.textContent).toContain("What runs by itself");
    await act(async () => {
      (container.querySelector("[data-testid='settings-automations-row']") as HTMLButtonElement).click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/automations");

    // Supported via org cloud schedules even when local Mac is disconnected
    mocks.push.mockReset();
    mocks.app.connectionStage = "disconnected";
    mocks.app.api = makeHostApiMocks({ supported: false });
    await render(<SettingsScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='settings-automations-row']")).not.toBeNull();
    });

    // Hidden when neither local nor org supports automations
    mocks.cloudCatalog = { api: makeCloudApiMocks({ managesOrg: false }) };
    await render(<SettingsScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='settings-automations-row']")).toBeNull();
    });
  });

  it("says which tickets start by themselves and that Autopilot is set on the computer", async () => {
    mocks.app.api = makeHostApiMocks({});
    mocks.params = { source: "local" };
    await render(<AutomationEditScreen />);
    const note = (id: string) => container.querySelector(`[data-testid='${id}']`)?.textContent ?? null;
    const choose = (trigger: string) => act(async () => {
      (container.querySelector(`[data-testid='edit-trigger-${trigger}']`) as HTMLButtonElement).click();
    });
    await waitFor(() => expect(container.querySelector("[data-testid='edit-trigger-githubIssue']")).not.toBeNull());
    expect(note("edit-approval-note")).toBeNull();
    await choose("githubIssue");
    expect(note("edit-approval-note")).toContain("Each issue waits for your approval");
    expect(note("edit-autopilot-note")).toContain("no pull request is opened");
    await choose("jiraIssue");
    expect(note("edit-approval-note")).toContain("Each issue waits for your approval");
    expect(note("edit-autopilot-note")).toBeNull();
    await choose("githubPr");
    expect(note("edit-approval-note")).toContain("Each pull request waits");
  });

  it("filters automations by search query, status pill, and trigger pill with clear-filters recovery", async () => {
    mocks.app.api = makeHostApiMocks({
      automations: [
        sampleLocal({ id: "loc-linear", name: "Linear triage and fix", enabled: true }),
        sampleLocal({
          id: "loc-paused",
          name: "Paused Nightly Audit",
          enabled: false,
          eventTrigger: null,
          issueTrigger: null,
          schedule: { kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2026-12-01T00:00:00Z" },
        }),
      ],
    });
    await render(<AutomationsListScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='automation-row-loc-linear']")).not.toBeNull();
      expect(container.querySelector("[data-testid='automation-row-loc-paused']")).not.toBeNull();
    });

    // Status filter: Paused
    await pick("status-filter-paused");
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).toBeNull();
    expect(container.querySelector("[data-testid='automation-row-loc-paused']")).not.toBeNull();

    // Trigger filter: Linear (none match paused + linear -> empty state with Clear filters)
    await pick("trigger-filter-linear");
    expect(container.querySelector("[data-testid='clear-automation-filters-button']")).not.toBeNull();

    await act(async () => {
      (container.querySelector("[data-testid='clear-automation-filters-button']") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).not.toBeNull();

    // Search toggle + query
    await pick("automations-search-button");
    await act(async () => {
      setInputValue(
        container.querySelector("[data-testid='automations-search-input']") as HTMLInputElement,
        "nightly",
      );
    });
    expect(container.querySelector("[data-testid='automation-row-loc-linear']")).toBeNull();
    expect(container.querySelector("[data-testid='automation-row-loc-paused']")).not.toBeNull();
  });

  it("creates a Jira issue automation with created/updated/deleted events and edits an Organization schedule via readOrgScheduleForEdit", async () => {
    // 1. Create Jira issue automation from mobile
    mocks.params = { scope: "local" };
    await render(<AutomationEditScreen />);
    await waitFor(() => {
      expect(container.querySelector("[data-testid='edit-trigger-jiraIssue']")).not.toBeNull();
    });
    await act(async () => {
      setInputValue(
        container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement,
        "Jira Triage",
      );
      (container.querySelector("[data-testid='edit-trigger-jiraIssue']") as HTMLButtonElement).click();
    });
    await waitFor(() => {
      expect(container.querySelector("[data-testid='edit-jira-project-input']")).not.toBeNull();
    });
    await act(async () => {
      setInputValue(
        container.querySelector("[data-testid='edit-jira-project-input']") as HTMLInputElement,
        "eng",
      );
      (container.querySelector("[data-testid='edit-jira-event-deleted']") as HTMLButtonElement).click();
      setInputValue(
        container.querySelector("[data-testid='edit-prompt-input']") as HTMLInputElement,
        "Handle Jira event",
      );
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-save-button']") as HTMLButtonElement).click();
    });
    expect(mocks.app.api.automationsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          name: "Jira Triage",
          workspace: "newWorktree",
          eventTrigger: expect.objectContaining({
            source: expect.objectContaining({
              kind: "jiraIssue",
              projectKey: "ENG",
              events: expect.arrayContaining(["created", "updated", "deleted"]),
            }),
          }),
        }),
      }),
    );

    // 2. Edit Organization Cloud Schedule (loads prompt via readOrgScheduleForEdit & saves cleanly)
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    mocks.params = { id: "org-sched-1", source: "organization", orgId: "org-1" };
    await render(<AutomationEditScreen />);
    await waitFor(() => {
      expect((container.querySelector("[data-testid='edit-prompt-input']") as HTMLInputElement).value).toBe(
        "Existing cloud prompt",
      );
    });
    await act(async () => {
      setInputValue(
        container.querySelector("[data-testid='edit-name-input']") as HTMLInputElement,
        "Daily Security Audit v2",
      );
    });
    await act(async () => {
      (container.querySelector("[data-testid='edit-save-button']") as HTMLButtonElement).click();
    });
    expect(mocks.cloudCatalog.api.updateOrgSchedule).toHaveBeenCalledWith(
      "org-1",
      "org-sched-1",
      expect.objectContaining({
        name: "Daily Security Audit v2",
        prompt: "Existing cloud prompt",
        confirmProviderSpend: true,
      }),
    );
  });

  const ticketSchedule = (fields: Partial<CloudOrgSchedule> = {}) =>
    sampleOrg({
      id: "org-tickets", name: "Take ready tickets", schedule: null, workspaceMode: "fresh", nextRunAt: null,
      githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [{ field: "label", operator: "is", value: "agent-ready" }], allowForkPullRequests: false },
      tickets: { working: 1, asleep: 2, needsYou: 1, queued: 0 },
      spend: { currency: "EUR", last24hMicros: 1_250_000, monthMicros: 9_000_000, dailyCapMicros: 5_000_000 },
      ...fields,
    });
  const ticketRunOf = (id: string, fields: Partial<CloudOrgScheduleRun> = {}): CloudOrgScheduleRun => ({
    id, scheduledFor: Date.now(), trigger: "github", state: "working", issue: { number: 12, title: "Fix the build", url: "https://github.com/acme/app/issues/12" },
    phase: "working", awakeSeconds: 2700, costMicros: 90_000, ...fields,
  });
  const byId = (id: string) => container.querySelector(`[data-testid='${id}']`) as HTMLButtonElement | null;

  it("shows a ticket automation's tickets and spend in the list, and a row it can only partly read beside it", async () => {
    mocks.cloudCatalog = { api: makeCloudApiMocks({ schedules: [ticketSchedule(), sampleOrg({ id: "org-odd", name: "Later", schedule: null, partlyRead: true, lastRun: undefined, lastRunAt: null, nextRunAt: null })] }) };
    mocks.params = { scope: "organization" };
    await render(<AutomationsListScreen />);
    await waitFor(() => expect(byId("automation-status-org-tickets")).not.toBeNull());
    expect(byId("automation-status-org-tickets")!.textContent).toBe("1 needs you · 1 working · 2 asleep");
    expect(byId("automation-spend-org-tickets")!.textContent).toBe("€1.25 of €5.00 in the last 24 hours, computer time only");
    expect(byId("automation-trigger-org-tickets")!.textContent).toContain("A ticket is ready");
    expect(byId("automation-trigger-org-odd")!.textContent).toContain("Set up in a newer version");
    expect(byId("automation-spend-org-odd")).toBeNull();
  });

  it("shows each ticket's phase, why it waits and its cost, and stops one after a question", async () => {
    const runs = [
      ticketRunOf("r-asleep", { phase: "asleep", needs: "checks", pr: { number: 40, url: "https://github.com/acme/app/pull/40" } }),
      ticketRunOf("r-new", { phase: "rehearsing-merge", waitReason: "moon-phase" }),
      ticketRunOf("r-asks", { phase: "needs-you", needs: "person", awake: false, note: "Which port should it use?" }),
      ticketRunOf("r-over", { state: "completed", phase: "merged" }),
    ];
    const cloudApi = { ...makeCloudApiMocks({ schedules: [ticketSchedule()], runs }), stopOrgScheduleRun: vi.fn(async () => ticketRunOf("r-asks", { state: "canceled", phase: "ended", category: "stopped-by-user" })) };
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("run-row-r-asks")).not.toBeNull());

    // What needs a person is first, what is over last.
    expect([...container.querySelectorAll("[data-testid^='run-row-']")].map((row) => row.getAttribute("data-testid"))).toEqual(["run-row-r-asks", "run-row-r-asleep", "run-row-r-new", "run-row-r-over"]);
    expect(byId("ticket-summary")!.textContent).toContain("Computer time only. Storage and model usage are not included.");
    expect(byId("run-row-r-asks")!.textContent).toContain("Needs youVM asleepWhich port should it use?");
    expect(byId("run-row-r-asleep")!.textContent).toContain("It goes on by itself when they finish. Its VM is asleep, no machine time is counted.");
    expect(byId("run-row-r-asleep")!.textContent).toContain("Pull request #40 · Awake 45 min · €0.09");
    expect(byId("run-row-r-new")!.textContent).toContain("Rehearsing merge");
    expect(byId("run-row-r-new")!.textContent).toContain("Waiting: moon phase.");
    // Nothing here that this app cannot do for tickets.
    expect(byId("detail-run-now-button")).toBeNull();
    expect(byId("detail-edit-button")).toBeNull();
    expect(byId("detail-edit-elsewhere")!.textContent).toContain("on a computer");
    expect(container.textContent).not.toContain("Edit to replace the prompt");
    expect(byId("stop-ticket-r-over")).toBeNull();
    expect(byId("stop-ticket-r-new")).not.toBeNull();

    await act(async () => { byId("stop-ticket-r-asks")!.click(); });
    expect(cloudApi.stopOrgScheduleRun).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith("Stop #12?", expect.stringContaining("free to be taken again"), expect.any(Array));
    const buttons = mocks.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
    await act(async () => { buttons.find((button) => button.text === "Stop")?.onPress?.(); });
    expect(cloudApi.stopOrgScheduleRun).toHaveBeenCalledWith("org-1", "org-tickets", "r-asks");

    await act(async () => { byId("detail-enabled-switch")!.click(); });
    expect(cloudApi.setOrgScheduleEnabled).toHaveBeenCalledWith("org-1", "org-tickets", false);
    await waitFor(() => expect(container.textContent).toContain("Paused. Running turns finish, for 30 minutes at most. Then the VMs sleep."));

    await act(async () => { byId("detail-delete-button")!.click(); });
    expect(mocks.alert).toHaveBeenLastCalledWith('Delete "Take ready tickets"?', expect.stringContaining("Its 4 tickets stop. VMs are switched off and archived."), expect.any(Array));
  });

  it("shows a VM that is on after its run ended, with Stop, and what the alarm is about", async () => {
    const cloudApi = { ...makeCloudApiMocks({ schedules: [ticketSchedule({ state: "paused", pausedReason: "merged-outside", pausedDetail: { ref: "v1.2", kind: "tag", commit: "9c04be1aa77d0e55" } })], runs: [ticketRunOf("r1", { state: "failed", phase: "ended", category: "agent-exited", awake: true })] }), stopOrgScheduleRun: vi.fn(async () => ticketRunOf("r1", { state: "failed", phase: "ended", awake: true })) };
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("stop-ticket-r1")).not.toBeNull());
    expect(byId("run-row-r1")!.textContent).toContain("EndedVM still onAgent exited.");
    expect(container.textContent).toContain("Something reached the tag v1.2 (9c04be1aa7) that TerminalX did not decide.");
    await act(async () => { byId("stop-ticket-r1")!.click(); });
    expect(mocks.alert).toHaveBeenCalledWith("Switch off the VM of #12?", expect.stringContaining("Nothing else changes"), expect.any(Array));
  });

  it("shows the first ticket to whoever has looked since before it came", async () => {
    const cloudApi = makeCloudApiMocks({ schedules: [ticketSchedule({ tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0 } })], runs: [] });
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render(<AutomationDetailScreen />);
      await waitFor(() => expect(byId("ticket-summary")).not.toBeNull());
      expect(byId("run-row-r1")).toBeNull();
      cloudApi.listOrgScheduleRuns.mockResolvedValue([ticketRunOf("r1")]);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await waitFor(() => expect(byId("run-row-r1")).not.toBeNull());
      // A look that fails says nothing and takes nothing away.
      cloudApi.listOrgScheduleRuns.mockRejectedValueOnce(new Error("The network was lost."));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(byId("run-row-r1")).not.toBeNull();
      expect(container.textContent).not.toContain("The network was lost.");
      // Nor does a slow one put an older state back.
      let late: (runs: CloudOrgScheduleRun[]) => void = () => {};
      cloudApi.listOrgScheduleRuns.mockImplementationOnce(() => new Promise<CloudOrgScheduleRun[]>((resolve) => { late = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      cloudApi.listOrgScheduleRuns.mockResolvedValue([ticketRunOf("r1", { state: "completed", phase: "merged" })]);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await waitFor(() => expect(byId("run-row-r1")!.textContent).toContain("Merged"));
      await act(async () => { late([ticketRunOf("r1")]); });
      expect(byId("run-row-r1")!.textContent).toContain("Merged");
    } finally { vi.useRealTimers(); }
  });

  it("says why a run ended without a result", async () => {
    mocks.cloudCatalog = { api: makeCloudApiMocks({ schedules: [ticketSchedule()], runs: [ticketRunOf("r1", { state: "failed", phase: "ended", category: "github-cli-missing" })] }) };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("run-row-r1")?.textContent).toContain("Its VM has no GitHub CLI that can open a pull request, so the agent was not started."));
  });

  it("says that a changed test waits for a person, where the others are merged without one", async () => {
    for (const [merge, shown] of [["verified", true], ["person", false], ["queue", false]] as const) {
      mocks.cloudCatalog = { api: makeCloudApiMocks({ schedules: [ticketSchedule({ autopilot: { merge } })], runs: [] }) };
      mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
      await render(<AutomationDetailScreen />);
      await waitFor(() => expect(byId("ticket-summary")).not.toBeNull());
      expect(byId("ticket-summary")!.textContent!.includes("Merges when verified. A ticket that changes an existing test waits for you; one that only adds tests does not.")).toBe(shown);
      await act(async () => { root.unmount(); });
      root = createRoot(container);
    }
    mocks.cloudCatalog = { api: makeCloudApiMocks({ schedules: [ticketSchedule({ autopilot: { merge: "verified", mergeChangedTests: true } })], runs: [] }) };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("ticket-summary")?.textContent).toContain("Merges when verified. A ticket that changes an existing test is merged too."));
  });

  it("says what is missing when a ticket automation cannot be resumed", async () => {
    const cloudApi = { ...makeCloudApiMocks({ schedules: [ticketSchedule({ state: "paused", pausedReason: "by-user" })], runs: [] }), setOrgScheduleEnabled: vi.fn(async () => { throw new CloudApiError("cloud_ticket_repository_not_connected", 422); }) };
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("detail-enabled-switch")).not.toBeNull());
    await act(async () => { byId("detail-enabled-switch")!.click(); });
    await waitFor(() => expect(container.textContent).toContain("Connect every private repository of this VM through the GitHub App first."));
  });

  it("offers a member no Stop, and tells an admin why one was refused", async () => {
    const cloudApi = { ...makeCloudApiMocks({ schedules: [ticketSchedule()], runs: [ticketRunOf("r1")] }), stopOrgScheduleRun: vi.fn(async () => { throw new CloudApiError("cloud_ticket_moon_phase", 409); }) };
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { automationId: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("stop-ticket-r1")).not.toBeNull());
    await act(async () => { byId("stop-ticket-r1")!.click(); });
    await act(async () => { (mocks.alert.mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[]).find((button) => button.text === "Stop")?.onPress?.(); });
    await waitFor(() => expect(container.textContent).toContain("The server refused this (cloud_ticket_moon_phase)."));

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    mocks.cloudSnapshot.organizations[0].organization.role = "member";
    await render(<AutomationDetailScreen />);
    await waitFor(() => expect(byId("run-row-r1")).not.toBeNull());
    expect(byId("stop-ticket-r1")).toBeNull();
  });

  it("does not save an automation this form cannot hold, and keeps the filters of one it can", async () => {
    const pullRequests = sampleOrg({ id: "org-pr", schedule: null, githubTrigger: { repositoryId: "row-1", event: "opened", filters: [{ field: "label", operator: "is", value: "review" }], allowForkPullRequests: false } });
    const cloudApi = makeCloudApiMocks({ schedules: [ticketSchedule(), pullRequests] });
    mocks.cloudCatalog = { api: cloudApi };
    mocks.params = { id: "org-tickets", source: "organization", orgId: "org-1" };
    await render(<AutomationEditScreen />);
    await waitFor(() => expect(container.textContent).toContain("Edit this one on a computer"));
    expect(byId("edit-save-button")!.disabled).toBe(true);

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    mocks.params = { id: "org-pr", source: "organization", orgId: "org-1" };
    await render(<AutomationEditScreen />);
    await waitFor(() => expect((byId("edit-name-input") as unknown as HTMLInputElement).value).toBe("Nightly Dependency Audit"));
    await act(async () => { setInputValue(byId("edit-name-input") as unknown as HTMLInputElement, "Review requests"); });
    await act(async () => { byId("edit-save-button")!.click(); });
    expect(cloudApi.updateOrgSchedule).toHaveBeenCalledWith("org-1", "org-pr", expect.objectContaining({ name: "Review requests", githubTrigger: pullRequests.githubTrigger }));
  });

  it("shows repeat counts on folded local runs and polls while a local run is active", async () => {
    vi.useFakeTimers();
    try {
      const pendingRun = {
        runId: "run-62",
        runNumber: 62,
        automationId: "loc-linear",
        trigger: "manual" as const,
        startedAt: "2026-12-31T22:22:55Z",
        status: "pending" as const,
        repeatCount: 1,
      };
      const foldedRun = {
        runId: "run-61",
        runNumber: 61,
        automationId: "loc-linear",
        trigger: "scheduled" as const,
        startedAt: "2026-12-31T22:21:14Z",
        endedAt: "2026-12-31T22:21:21Z",
        status: "failed" as const,
        error: "The first check exited with status 1.",
        repeatCount: 3,
        lastRepeatAt: "2026-12-31T22:22:59Z",
      };
      const finishedRun = {
        ...pendingRun,
        endedAt: "2026-12-31T22:23:00Z",
        status: "failed" as const,
        error: "The first check exited with status 1.",
      };
      let calls = 0;
      let resolveSlowPoll: (() => void) | null = null;
      const api = makeHostApiMocks({ automations: [sampleLocal()], runs: [pendingRun, foldedRun] });
      api.automationsRuns = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return { automationId: "loc-linear", runs: [pendingRun, foldedRun] };
        if (calls === 2) {
          await new Promise<void>((resolve) => { resolveSlowPoll = resolve; });
          return { automationId: "loc-linear", runs: [pendingRun, foldedRun] };
        }
        return { automationId: "loc-linear", runs: [finishedRun, foldedRun] };
      });
      mocks.app.api = api;
      mocks.params = { automationId: "loc-linear", source: "local" };

      await render(<AutomationDetailScreen />);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(byId("run-row-run-61")?.textContent).toContain("3×");
      expect(byId("run-row-run-62")?.textContent).toContain("Queued");
      const listCallsBeforePoll = api.automationsList.mock.calls.length;

      // First 3s tick starts poll #2 (in-flight); a second 3s tick must not overlap or call state.refresh().
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500);
      });
      expect(calls).toBe(2);
      expect(api.automationsList.mock.calls.length).toBe(listCallsBeforePoll);

      // Finish poll #2 (still pending), then let poll #3 complete the run and trigger one summary refresh.
      await act(async () => {
        resolveSlowPoll?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });

      expect(calls).toBe(3);
      expect(byId("run-row-run-62")?.textContent).toContain("Failed");
      expect(api.automationsList.mock.calls.length).toBe(listCallsBeforePoll + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
