// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type SanitizedDuty } from "./host-api";
import {
  BOTS_MANAGE_FORBIDDEN_MESSAGE,
  BOTS_MANAGE_UNAVAILABLE_MESSAGE,
  buildUpcomingDutiesTimeline,
  countPendingHandoffs,
  formatSpendUsd,
  isOptimisticConflict,
  useBotManageDetail,
  useBotsFleetManage,
  validateQuietHours,
  type UseBotManageDetailResult,
  type UseBotsFleetManageResult,
} from "./use-bots-manage";

vi.mock("expo-crypto", () => ({ randomUUID: () => "bots-manage-test" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  const emit = (method: string) => {
    for (const listener of [...listeners]) listener({ method });
  };
  return { api, request, emit };
}

describe("PRO-638 pure helpers", () => {
  it("validates quiet hours, formats USD spend, detects conflicts, and builds upcoming duties timeline", () => {
    expect(validateQuietHours(null)).toBeNull();
    expect(validateQuietHours({ from: "22:00", to: "07:00" })).toBeNull();
    expect(validateQuietHours({ from: "22:00", to: "22:00" })).toMatch(/different/i);
    expect(validateQuietHours({ from: "25:00", to: "07:00" })).toMatch(/HH:MM/i);

    expect(formatSpendUsd(0)).toBe("$0.00");
    expect(formatSpendUsd(0.002)).toBe("<$0.01");
    expect(formatSpendUsd(3.456)).toBe("$3.46");

    expect(isOptimisticConflict({ ok: false, code: "conflict", message: "changed" })).toBe(true);
    expect(isOptimisticConflict({ ok: false, code: "forbidden", message: "nope" })).toBe(false);
    expect(isOptimisticConflict({ ok: true, value: {} })).toBe(false);

    const now = Date.parse("2026-12-11T10:00:00Z");
    const duties: SanitizedDuty[] = [
      {
        id: "d-disabled",
        name: "Disabled",
        enabled: false,
        prompt: "p",
        schedule: { kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2026-12-11T09:00:00Z" },
        nextRunAt: "2026-12-11T10:05:00Z",
      },
      {
        id: "d-later",
        name: "Afternoon Check",
        enabled: true,
        prompt: "p",
        schedule: { kind: "preset", preset: "daily", hour: 14, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2026-12-11T14:00:00Z" },
        nextRunAt: "2026-12-11T14:00:00Z",
        bot: { id: "b1", reportsTo: "terminalx" },
      },
      {
        id: "d-overdue",
        name: "Overdue Check",
        enabled: true,
        prompt: "p",
        schedule: { kind: "cron", cron: "*/15 * * * *", weekdays: [], timezone: "UTC", dtstart: "2026-12-11T09:00:00Z" },
        nextRunAt: "2026-12-11T09:50:00Z",
        bot: { id: "b1", reportsTo: "terminalx" },
      },
    ];
    const timeline = buildUpcomingDutiesTimeline(duties, now);
    expect(timeline.map((e) => e.dutyId)).toEqual(["d-overdue", "d-later"]);
    expect(timeline[0]).toMatchObject({ isOverdue: true, scheduleSummary: "Every 15 minutes", botId: "b1" });
    expect(timeline[1]).toMatchObject({ isOverdue: false, scheduleSummary: "Daily at 14:00" });

    expect(
      countPendingHandoffs({
        revision: 1,
        handoffs: [
          { number: 1, from: "b1", to: "b2", by: "b1", title: "Open", state: "waiting", depth: 1, created: "", modified: "", waitingMessages: 1 },
          { number: 2, from: "b1", to: "b2", by: "b1", title: "Done", state: "answered", depth: 1, created: "", modified: "", waitingMessages: 0 },
        ],
        waitingMessages: 1,
        undelivered: [{ id: "m1", at: "", from: "b1", to: "b2", kind: "handoff", tries: 3, error: "offline", held: true }],
        unreadable: 0,
        unreadableHandoffs: 0,
        unreadableMessages: 0,
        maxDepth: 3,
      }),
    ).toEqual({ openHandoffs: 1, waitingMessages: 1, undelivered: 1 });
  });
});

describe("PRO-638 React hooks (useBotsFleetManage & useBotManageDetail)", () => {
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

  it("loads fleet data, enforces Viewer read-only, handles Team Brief optimistic conflicts, and refreshes on bots.changed", async () => {
    let briefCalls = 0;
    let briefWriteCount = 0;
    const { api, emit } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { bots: 1, botsManage: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "bots.templates") return { ok: true, value: { templates: [{ id: "tpl-1", title: "Triage", description: "", role: "", skills: [], duties: [] }] } };
      if (method === "bots.brief") {
        briefCalls += 1;
        return {
          ok: true,
          value: { text: `Brief v${briefCalls}`, hash: `h${briefCalls}`, mtimeMs: 100 * briefCalls, lines: 1, modified: "", outside: false, cut: false, unreadable: null, limit: 8192 },
        };
      }
      if (method === "bots.handoffs") return { ok: true, value: { revision: 1, handoffs: [], waitingMessages: 0, undelivered: [], unreadable: 0, unreadableHandoffs: 0, unreadableMessages: 0, maxDepth: 3 } };
      if (method === "bots.spend") return { ok: true, value: { day: "2026-12-11", totalUsd: 1.25, bots: [] } };
      if (method === "bots.writeBrief") {
        briefWriteCount += 1;
        if (briefWriteCount === 1) {
          expect(params).toMatchObject({ expectedHash: "h1", expectedMtimeMs: 100 });
          return { ok: false, refusal: { code: "conflict", message: "Modified on desktop" } };
        }
        expect(params).toEqual({ text: "Forced brief" });
        return {
          ok: true,
          value: { text: "Forced brief", hash: "h-new", mtimeMs: 500, lines: 1, modified: "", outside: false, cut: false, unreadable: null, limit: 8192 },
        };
      }
      if (method === "bots.resumeAll") return { ok: true, value: { revision: 2, bots: [], unreadable: 0 } };
      return { ok: true, value: {} };
    });

    let latest!: UseBotsFleetManageResult;
    function Harness({ scope }: { scope?: "driver" | "viewer" }) {
      latest = useBotsFleetManage({ api, scope });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(true);
    expect(latest.canDrive).toBe(true);
    expect(latest.templates).toHaveLength(1);
    expect(latest.brief?.text).toBe("Brief v1");
    expect(latest.spend?.totalUsd).toBe(1.25);

    // First write hits conflict -> briefConflict becomes true.
    let res = await act(async () => latest.writeBrief("My edit"));
    expect(res).toMatchObject({ ok: false, code: "conflict" });
    expect(latest.briefConflict).toBe(true);

    // Force overwrite succeeds and clears briefConflict.
    res = await act(async () => latest.writeBrief("Forced brief", { force: true }));
    expect(res.ok).toBe(true);
    expect(latest.briefConflict).toBe(false);
    expect(latest.brief?.hash).toBe("h-new");

    // Live refresh on bots.changed event.
    await act(async () => {
      emit("bots.changed");
    });
    expect(briefCalls).toBe(2);

    // Viewer scope blocks mutations locally before sending.
    await act(async () => {
      root.render(<Harness scope="viewer" />);
    });
    const blocked = await act(async () => latest.resumeAll());
    expect(blocked).toEqual({ ok: false, code: "forbidden", message: BOTS_MANAGE_FORBIDDEN_MESSAGE });
  });

  it("handles per-bot Role/Memory conflict detection, Duties CRUD, backlog items, chat apps, and quiet hours", async () => {
    const calls: string[] = [];
    const { api } = makeApi(async (method, params) => {
      calls.push(method);
      if (method === "sync.capabilities") return { ok: true, value: { bots: 1, botsManage: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "bots.suggestions") return { ok: true, value: { botId: "b1", suggestions: [{ number: 1, title: "Fix flake", why: "CI", state: "open", created: "", from: { kind: "lookAround" } }], unreadable: 0 } };
      if (method === "bots.memory") {
        return {
          ok: true,
          value: {
            botId: "b1",
            role: { path: "ROLE.md", text: "Old role", limit: 8192, shownLimit: 8192, cut: 0, hash: "rh1", mtimeMs: 200, editable: true, bytes: 8, overLimit: false, problem: null, templateTitle: null, versions: [] },
            memory: {
              off: false,
              budget: 100,
              readLimit: 4096,
              workingPlace: "bot",
              read: 1,
              places: [{ key: "bot", path: "MEMORY.md", hash: "mh1", mtimeMs: 300, text: "- note 1", lines: ["- note 1"], read: true, readLines: 1, notRead: 0, archiveLines: 0, bytes: 8, overLimit: false }],
              topics: [],
            },
            changes: [],
            totalChanges: 0,
            unreadableChanges: 0,
            secrets: [],
          },
        };
      }
      if (method === "bots.handoffs") return { ok: true, value: { revision: 1, handoffs: [], waitingMessages: 0, undelivered: [], unreadable: 0, unreadableHandoffs: 0, unreadableMessages: 0, maxDepth: 3 } };
      if (method === "bots.spend") return { ok: true, value: { day: "2026-12-11", totalUsd: 0.42, bots: [{ botId: "b1", name: "Sentry", usd: 0.42 }] } };
      if (method === "bots.chatApps") return { ok: true, value: { botId: "b1", services: [], alsoSendsTo: [], activity: [] } };
      if (method === "bots.quietHours") return { ok: true, value: { botId: "b1", quietHours: { from: "22:00", to: "07:00" } } };
      if (method === "bots.writeRole") return { ok: false, refusal: { code: "conflict", message: "Role changed externally" } };
      if (method === "bots.writeMemory") {
        expect(params).toMatchObject({ id: "b1", expectedHash: "mh1", expectedMtimeMs: 300, addNote: "New fact" });
        return { ok: true, value: { botId: "b1", place: "bot", hash: "mh2", mtimeMs: 350, text: "- note 1\n- New fact", changes: [] } };
      }
      if (method === "bots.dutyRunNow") return { ok: true, value: { run: { runId: "r1", runNumber: 1, automationId: "d1", trigger: "manual", status: "running", repeatCount: 0 } } };
      if (method === "bots.itemGive") return { ok: true, value: { item: null, delivery: { sent: true } } };
      if (method === "bots.setQuietHours") return { ok: true, value: { botId: "b1", quietHours: params?.quietHours ?? null } };
      return { ok: true, value: {} };
    });

    let latest!: UseBotManageDetailResult;
    function Harness() {
      latest = useBotManageDetail({ api, botId: "b1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(true);
    expect(latest.suggestions).toHaveLength(1);
    expect(latest.quietHours).toEqual({ from: "22:00", to: "07:00" });

    // Role conflict sets roleConflict flag.
    const roleRes = await act(async () => latest.writeRole("New role"));
    expect(roleRes).toMatchObject({ ok: false, code: "conflict" });
    expect(latest.roleConflict).toBe(true);
    act(() => latest.clearRoleConflict());
    expect(latest.roleConflict).toBe(false);

    // Memory write updates place hash & text in local state.
    const memRes = await act(async () => latest.writeMemory({ addNote: "New fact" }));
    expect(memRes.ok).toBe(true);
    expect(latest.memory?.memory.places[0]?.hash).toBe("mh2");

    // Duty runNow + itemGive + invalid quietHours rejection + valid quietHours clear.
    expect((await act(async () => latest.dutyRunNow("d1"))).ok).toBe(true);
    expect((await act(async () => latest.itemGive("Triage alert"))).ok).toBe(true);
    expect(await act(async () => latest.setQuietHours({ from: "99:99", to: "07:00" }))).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
    expect(await act(async () => latest.setQuietHours(null))).toMatchObject({ ok: true });
    expect(latest.quietHours).toBeNull();
    expect(calls).toContain("bots.dutyRunNow");
    expect(calls).toContain("bots.itemGive");
  });

  it("degrades gracefully when host omits botsManage capability", async () => {
    const { api } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { bots: 1 } };
      return { ok: true, value: {} };
    });

    let latest!: UseBotsFleetManageResult;
    function Harness() {
      latest = useBotsFleetManage({ api, scope: "driver" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(false);
    expect(await act(async () => latest.resumeAll())).toEqual({
      ok: false,
      code: "unsupported",
      message: BOTS_MANAGE_UNAVAILABLE_MESSAGE,
    });
  });
});
