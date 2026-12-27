// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudApi, ORG_SCHEDULES_CAPABILITY, type CloudOrgSchedule } from "../cloud/api";
import type { HostConnection } from "../transport/connection";
import { HostApi, type ResidentPersonaView, type SanitizedAutomation } from "./host-api";
import {
  AUTOMATIONS_FORBIDDEN_MESSAGE,
  describeLocalSchedule,
  describeOrgScheduleTiming,
  mergeAndFilterAutomations,
  useAutomations,
  type UseAutomationsResult,
} from "./use-automations";

vi.mock("expo-crypto", () => ({ randomUUID: () => "auto-idem-uuid" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeHostApi(
  handler: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  return { api, request };
}

function makeCloudApi(
  handler: (call: { method: string; url: string; body: unknown; headers: Record<string, string> }) => {
    status?: number;
    body?: unknown;
  },
) {
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const call = {
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      headers: (init.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const ans = handler(call);
    const status = ans.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (ans.body === undefined ? "" : JSON.stringify(ans.body)),
    } as Response;
  };
  const client = new CloudApi({
    origin: "https://login.terminalx.ai",
    accessToken: async () => "tok-1",
    fetch: fetcher as never,
  });
  return { client, calls };
}

const sampleLocal = (overrides: Partial<SanitizedAutomation> = {}): SanitizedAutomation => ({
  id: "loc-1",
  name: "Local PR Reviewer",
  enabled: true,
  projectId: "proj-1",
  projectName: "raccoon",
  isDuty: false,
  harness: "claude",
  model: "claude-sonnet-4-6",
  mode: "auto",
  prompt: "Review PRs",
  workspace: "newWorktree",
  reuseSession: false,
  archiveOnComplete: true,
  keepLatestRunVisible: true,
  schedule: { kind: "cron", cron: "*/15 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-12-11T09:00:00Z" },
  missedRunGraceMinutes: 30,
  nextRunAt: "2026-12-11T10:15:00Z",
  lastRunAt: "2026-12-11T10:00:00Z",
  lastOutcome: "completed",
  created: "2026-12-01T00:00:00Z",
  modified: "2026-12-11T10:00:00Z",
  ...overrides,
});

const sampleOrg = (overrides: Partial<CloudOrgSchedule> = {}): CloudOrgSchedule => ({
  id: "org-sched-1",
  updatedAt: 1700000000000,
  workspaceId: "ws-1",
  name: "Cloud Nightly Build",
  createdBy: "usr-1",
  agent: "codex",
  model: "gpt-5.4",
  mode: "acceptEdits",
  promptBytes: 32,
  schedule: { preset: "daily", hour: 2, minute: 0, weekdays: [], timezone: "UTC" },
  workspaceMode: "existing",
  archiveOnPrMerge: false,
  missedRunPolicy: "skip",
  completionPolicy: "suspend",
  maxRunMinutes: 60,
  state: "active",
  nextRunAt: 1700086400000,
  ...overrides,
});

const sampleResident = (overrides: Partial<ResidentPersonaView> = {}): ResidentPersonaView => ({
  id: "res-1",
  name: "CI Guardian",
  role: "Watches main branch CI",
  model: "claude-sonnet-4-6",
  enabled: true,
  sessionGeneration: 2,
  habits: [],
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
  heartbeatStatus: { kind: "scheduled", nextBeatAt: "2026-12-11T10:30:00Z", effectiveIntervalMinutes: 30 },
  nextHabits: [],
  operatorScope: { enabled: true, allowedTools: ["read_file"], allowedRepoPaths: ["src/"], denyDestructive: true, maxConcurrentSessions: 2 },
  rotationPolicy: { thresholdRatio: 0.8, keepRecentExchanges: 2, maxEarlierExchanges: 10, maxHandoffChars: 12000 },
  activeSessions: 1,
  ...overrides,
});

describe("PRO-640 pure helpers", () => {
  it("describes schedules and merges/filters local + organization automations", () => {
    expect(describeLocalSchedule(sampleLocal().schedule)).toBe("Every 15 min");
    expect(describeOrgScheduleTiming({ preset: "weekdays", hour: 9, minute: 5, weekdays: [], timezone: "UTC" })).toBe(
      "Weekdays at 09:05",
    );

    const local = [
      sampleLocal({ id: "loc-1", name: "Alpha Local", enabled: true }),
      sampleLocal({
        id: "loc-2",
        name: "Linear Triage",
        enabled: false,
        eventTrigger: {
          source: { kind: "linearIssue", teamId: "t1", teamName: "Platform", labels: [], report: { comment: true, commentOnFailure: false } },
          pollIntervalMinutes: 10,
          maxRunsPerTick: 2,
        },
      }),
    ];
    const org = [sampleOrg({ id: "org-1", name: "Beta Org", state: "paused", pausedReason: "by-user" })];

    const all = mergeAndFilterAutomations({ local, organization: org, orgId: "org-1" });
    expect(all.map((a) => [a.source, a.name, a.triggerKind])).toEqual([
      ["local", "Alpha Local", "cron"],
      ["organization", "Beta Org", "schedule"],
      ["local", "Linear Triage", "linear"],
    ]);

    expect(
      mergeAndFilterAutomations({ local, organization: org, orgId: "org-1", filter: { scope: "organization" } }).map(
        (a) => a.id,
      ),
    ).toEqual(["org-1"]);

    expect(
      mergeAndFilterAutomations({ local, organization: org, orgId: "org-1", filter: { status: "paused" } }).map(
        (a) => a.id,
      ),
    ).toEqual(["org-1", "loc-2"]);

    expect(
      mergeAndFilterAutomations({ local, organization: org, orgId: "org-1", filter: { trigger: "linear" } }).map(
        (a) => a.id,
      ),
    ).toEqual(["loc-2"]);

    expect(
      mergeAndFilterAutomations({ local, organization: org, orgId: "org-1", filter: { search: "beta" } }).map(
        (a) => a.id,
      ),
    ).toEqual(["org-1"]);
  });
});

describe("PRO-640 useAutomations hook", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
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

  it("merges local Phone RPC automations + residents with Cloud REST org schedules and routes mutations by source", async () => {
    const { api: hostApi } = makeHostApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { automations: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "automations.list") return { ok: true, value: { automations: [sampleLocal()] } };
      if (method === "residents.list") return { ok: true, value: { residents: [sampleResident()] } };
      if (method === "automations.setEnabled") {
        return { ok: true, value: { automation: sampleLocal({ enabled: Boolean(params?.enabled) }) } };
      }
      if (method === "automations.runs") {
        return {
          ok: true,
          value: {
            automationId: "loc-1",
            runs: [
              { runId: "lr-1", runNumber: 1, automationId: "loc-1", trigger: "scheduled", startedAt: "2026-12-11T08:00:00Z", status: "completed", repeatCount: 0 },
              { runId: "lr-3", runNumber: 3, automationId: "loc-1", trigger: "scheduled", startedAt: "2026-12-11T10:00:00Z", status: "completed", repeatCount: 0 },
              { runId: "lr-2", runNumber: 2, automationId: "loc-1", trigger: "scheduled", startedAt: "2026-12-11T09:00:00Z", status: "completed", repeatCount: 0 },
            ],
          },
        };
      }
      if (method === "residents.setEnabled") {
        return { ok: true, value: { resident: sampleResident({ enabled: Boolean(params?.enabled) }) } };
      }
      return { ok: true, value: {} };
    });

    const { client: cloudApi } = makeCloudApi((call) => {
      if (call.url.endsWith("/capabilities")) {
        return { body: { organizations: [], capabilities: { flags: { [ORG_SCHEDULES_CAPABILITY]: true } } } };
      }
      if (call.method === "GET" && call.url.endsWith("/cloud-schedules")) {
        return { body: { schedules: [sampleOrg()] } };
      }
      if (call.method === "POST" && call.url.endsWith("/cloud-schedules/org-sched-1/pause")) {
        return { body: { schedule: sampleOrg({ state: "paused", pausedReason: "by-user" }) } };
      }
      if (call.method === "POST" && call.url.endsWith("/cloud-schedules/org-sched-1/run-now")) {
        return { body: { run: { id: "or-1", scheduledFor: 1700000000000, trigger: "manual", state: "queued" }, duplicate: false } };
      }
      if (call.method === "GET" && call.url.endsWith("/cloud-schedules/org-sched-1")) {
        return {
          body: {
            schedule: sampleOrg(),
            runs: [
              { id: "or-1", scheduledFor: 1700000000000, startedAt: 1700000005000, trigger: "manual", state: "completed" },
              { id: "or-3", scheduledFor: 1700007200000, startedAt: 1700007205000, trigger: "schedule", state: "running" },
              { id: "or-2", scheduledFor: 1700003600000, startedAt: 1700003605000, trigger: "schedule", state: "completed" },
            ],
          },
        };
      }
      return { status: 404 };
    });
    await cloudApi.organizations();

    let latest!: UseAutomationsResult;
    function Harness() {
      latest = useAutomations({ hostApi, cloudApi, orgId: "org-1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.localSupported).toBe(true);
    expect(latest.localOffline).toBe(false);
    expect(latest.orgSupported).toBe(true);
    expect(latest.automations).toHaveLength(2);
    expect(latest.residents).toHaveLength(1);

    const localItem = latest.automations.find((a) => a.source === "local")!;
    const orgItem = latest.automations.find((a) => a.source === "organization")!;

    // Toggle local via Phone RPC and org via Cloud REST.
    expect((await act(async () => latest.toggleAutomation(localItem, false))).ok).toBe(true);
    expect(latest.automations.find((a) => a.id === "loc-1")?.enabled).toBe(false);

    expect((await act(async () => latest.toggleAutomation(orgItem, false))).ok).toBe(true);
    expect(latest.automations.find((a) => a.id === "org-sched-1")?.enabled).toBe(false);

    // Run org schedule now + load run histories for both sources.
    const orgRun = await act(async () => latest.runAutomationNow(orgItem));
    expect(orgRun).toMatchObject({ ok: true, value: { runId: "or-1", source: "organization", status: "queued" } });

    expect((await latest.loadRunHistory(localItem)).map((r) => r.runId)).toEqual(["lr-3", "lr-2", "lr-1"]);
    expect((await latest.loadRunHistory(orgItem)).map((r) => r.runId)).toEqual(["or-3", "or-2", "or-1"]);

    // Toggle resident persona.
    expect((await act(async () => latest.setResidentEnabled("res-1", false))).ok).toBe(true);
    expect(latest.residents[0]?.enabled).toBe(false);
  });

  it("keeps organization schedules fully manageable when the local Mac is offline or unreachable", async () => {
    const { api: offlineHostApi } = makeHostApi(async () => {
      throw new Error("Host disconnected");
    });

    const { client: cloudApi, calls } = makeCloudApi((call) => {
      if (call.url.endsWith("/capabilities")) {
        return { body: { organizations: [], capabilities: { flags: { [ORG_SCHEDULES_CAPABILITY]: true } } } };
      }
      if (call.method === "GET" && call.url.endsWith("/cloud-schedules")) {
        return { body: { schedules: [sampleOrg()] } };
      }
      if (call.method === "DELETE" && call.url.endsWith("/cloud-schedules/org-sched-1")) {
        return { status: 204 };
      }
      return { status: 200, body: {} };
    });
    await cloudApi.organizations();

    let latest!: UseAutomationsResult;
    function Harness() {
      latest = useAutomations({ hostApi: offlineHostApi, cloudApi, orgId: "org-1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.localOffline).toBe(true);
    expect(latest.localSupported).toBe(false);
    expect(latest.localError).toMatch(/disconnected/i);
    expect(latest.orgError).toBeNull();
    expect(latest.automations).toHaveLength(1);
    expect(latest.automations[0]?.source).toBe("organization");

    // Org schedule deletion still works with local Mac offline.
    const del = await act(async () => latest.deleteAutomation(latest.automations[0]!));
    expect(del).toEqual({ ok: true, value: { id: "org-sched-1", deleted: true } });
    expect(latest.automations).toHaveLength(0);
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("blocks local automation and resident mutations on Viewer devices", async () => {
    const { api: hostApi } = makeHostApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { automations: 1 } };
      if (method === "automations.list") return { ok: true, value: { automations: [sampleLocal()] } };
      if (method === "residents.list") return { ok: true, value: { residents: [sampleResident()] } };
      return { ok: true, value: {} };
    });

    let latest!: UseAutomationsResult;
    function Harness() {
      latest = useAutomations({ hostApi, scope: "viewer" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.localSupported).toBe(true);
    expect(latest.canDriveLocal).toBe(false);
    expect(await act(async () => latest.toggleAutomation(latest.automations[0]!, false))).toEqual({
      ok: false,
      code: "forbidden",
      message: AUTOMATIONS_FORBIDDEN_MESSAGE,
    });
    expect(await act(async () => latest.setResidentEnabled("res-1", false))).toEqual({
      ok: false,
      code: "forbidden",
      message: AUTOMATIONS_FORBIDDEN_MESSAGE,
    });
  });
});
