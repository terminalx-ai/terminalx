import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_RUN_PERMISSION_MODE } from "@terminalx/portable/agentSettings";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
  return {
    invoke: vi.fn(),
    listen: vi.fn(async (event: string, cb: (ev: { payload: unknown }) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event) ?? [];
        listeners.set(
          event,
          current.filter((item) => item !== cb),
        );
      };
    }),
    emit(event: string, payload: unknown = {}) {
      for (const cb of listeners.get(event) ?? []) {
        cb({ payload });
      }
    },
    clearListeners() {
      listeners.clear();
    },
    createSession: vi.fn(),
    createQuickChat: vi.fn(),
    listHarnesses: vi.fn(),
    ensureStarted: vi.fn(),
    send: vi.fn(),
    sendToPortfolioManager: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

vi.mock("@/lib/api", () => ({
  invoke: mocks.invoke,
  errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
  api: {
    createSession: mocks.createSession,
    createQuickChat: mocks.createQuickChat,
    listHarnesses: mocks.listHarnesses,
  },
  agent: {
    ensureStarted: mocks.ensureStarted,
    send: mocks.send,
    sendToPortfolioManager: mocks.sendToPortfolioManager,
  },
}));

import {
  PORTFOLIO_MANAGER_SKILL,
  PORTFOLIO_MANAGER_STARTER_PROMPT,
  WORKSTREAMS_CHANGED_EVENT,
  appendWorkstreamChangelog,
  bootWorkstreamsStore,
  createPortfolioManagerThread,
  getWorkstreamReports,
  publishWorkstreamReport,
  refreshWorkstreamChangelog,
  refreshWorkstreamReports,
  resetWorkstreamsStoreForTests,
  setPortfolioManager,
  type ChangelogEntry,
  type WorkstreamReport,
} from "./workstreams";

function makeSession(id: string, tabId = "tab-1"): SessionEntry {
  return {
    id,
    projectPath: "/repo",
    cwd: "/repo",
    title: "Portfolio Manager",
    created: "2026-12-22T00:00:00Z",
    modified: "2026-12-22T00:00:00Z",
    archived: false,
    tabs: [
      {
        id: tabId,
        harness: "claude",
        model: "",
        permissionMode: "auto",
        status: "idle",
        created: "2026-12-22T00:00:00Z",
        modified: "2026-12-22T00:00:00Z",
      },
    ],
  } as SessionEntry;
}

describe("workstreams store and portfolio-manager playbook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clearListeners();
    resetWorkstreamsStoreForTests();
  });

  it("exports the portfolio-manager starter playbook with required tools and permission guardrails", () => {
    expect(PORTFOLIO_MANAGER_SKILL.id).toBe("portfolio-manager");
    expect(PORTFOLIO_MANAGER_SKILL.prompt).toBe(PORTFOLIO_MANAGER_STARTER_PROMPT);
    for (const tool of [
      "sections_list",
      "quota_pace_get",
      "workstream_report_get",
      "workstream_changelog_list",
      "workstream_report_publish",
      "workstream_changelog_append",
    ]) {
      expect(PORTFOLIO_MANAGER_STARTER_PROMPT).toContain(tool);
    }
    expect(PORTFOLIO_MANAGER_STARTER_PROMPT).toMatch(/permission/i);
  });

  it("refreshes, publishes reports, appends changelog, and updates portfolio manager", async () => {
    const sampleReport: WorkstreamReport = {
      sectionId: "sec-schema",
      goal: "Unify v3 schema",
      finishLine: "Zero regression on core-24",
      cadenceNote: "Daily check",
      milestones: [
        {
          id: "m1",
          title: "Wave 1",
          status: "done",
          updatedAt: "2026-12-22T10:00:00Z",
        },
      ],
      updatedAt: "2026-12-22T10:00:00Z",
      updatedBySessionId: "mgr-1",
      updatedByLabel: "Schema Program Manager",
    };

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "workstreams_reports_get") {
        return { portfolioManagerSessionId: "pm-0", reports: {} };
      }
      if (cmd === "workstreams_report_publish") {
        return sampleReport;
      }
      if (cmd === "workstreams_portfolio_manager_set") {
        return {
          portfolioManagerSessionId: "pm-1",
          reports: { "sec-schema": sampleReport },
        };
      }
      if (cmd === "workstreams_changelog_append") {
        return {
          id: "log-1",
          ts: "2026-12-22T10:05:00Z",
          sectionId: "sec-schema",
          kind: "decision",
          summary: "Prioritize Wave 3",
        } satisfies ChangelogEntry;
      }
      if (cmd === "workstreams_changelog_list") {
        return { entries: [], hasMore: false, nextBefore: null };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const loaded = await refreshWorkstreamReports();
    expect(loaded.portfolioManagerSessionId).toBe("pm-0");
    expect(getWorkstreamReports().loaded).toBe(true);

    const published = await publishWorkstreamReport({
      sectionId: "sec-schema",
      goal: "Unify v3 schema",
      finishLine: "Zero regression on core-24",
      milestones: [{ id: "m1", title: "Wave 1", status: "done" }],
    });
    expect(published.sectionId).toBe("sec-schema");
    expect(getWorkstreamReports().reports["sec-schema"]?.goal).toBe("Unify v3 schema");

    const pmState = await setPortfolioManager("pm-1");
    expect(pmState.portfolioManagerSessionId).toBe("pm-1");
    expect(getWorkstreamReports().portfolioManagerSessionId).toBe("pm-1");

    const entry = await appendWorkstreamChangelog({
      sectionId: "sec-schema",
      kind: "decision",
      summary: "Prioritize Wave 3",
    });
    expect(entry.id).toBe("log-1");
    expect(mocks.invoke).toHaveBeenCalledWith("workstreams_changelog_append", {
      input: {
        sectionId: "sec-schema",
        kind: "decision",
        summary: "Prioritize Wave 3",
      },
    });
  });

  it("refreshes changelog with filters and reacts to workstreams_changed events", async () => {
    let reportCount = 0;
    let logCount = 0;
    mocks.invoke.mockImplementation(async (cmd: string, args?: { query?: unknown }) => {
      if (cmd === "workstreams_reports_get") {
        reportCount += 1;
        return {
          portfolioManagerSessionId: reportCount > 1 ? "pm-2" : "pm-1",
          reports: {},
        };
      }
      if (cmd === "workstreams_changelog_list") {
        logCount += 1;
        return {
          entries: [
            {
              id: `entry-${logCount}`,
              ts: "2026-12-22T11:00:00Z",
              sectionId: "sec-a",
              kind: "quota_rebalance",
              summary: `Rebalance #${logCount}`,
            },
          ],
          hasMore: true,
          nextBefore: `entry-${logCount}`,
        };
      }
      throw new Error(`Unexpected command ${cmd} with ${JSON.stringify(args)}`);
    });

    await bootWorkstreamsStore();
    const page = await refreshWorkstreamChangelog({
      sectionId: "sec-a",
      kind: "quota_rebalance",
      limit: 25,
    });
    expect(page.entries).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("workstreams_changelog_list", {
      query: { sectionId: "sec-a", kind: "quota_rebalance", limit: 25 },
    });

    mocks.emit(WORKSTREAMS_CHANGED_EVENT, { kind: "portfolio_manager_set" });
    await vi.waitFor(() => {
      expect(getWorkstreamReports().portfolioManagerSessionId).toBe("pm-2");
    });
    expect(logCount).toBeGreaterThanOrEqual(2);
  });

  it("creates a Portfolio Manager quick chat when projectPath is omitted and sets portfolioManagerSessionId", async () => {
    const created = makeSession("pm-quick", "tab-quick");
    mocks.listHarnesses.mockResolvedValue([{ id: "codex", available: true }]);
    mocks.createQuickChat.mockResolvedValue(created);
    mocks.ensureStarted.mockResolvedValue(undefined);
    mocks.sendToPortfolioManager.mockResolvedValue({ delivered: true });
    mocks.invoke.mockResolvedValue({
      portfolioManagerSessionId: "pm-quick",
      reports: {},
    });

    const session = await createPortfolioManagerThread();
    expect(session.id).toBe("pm-quick");
    expect(mocks.createQuickChat).toHaveBeenCalledWith({
      title: "Portfolio Manager",
      tab: { harness: "codex", permissionMode: FIRST_RUN_PERMISSION_MODE },
    });
    expect(mocks.invoke).toHaveBeenCalledWith("workstreams_portfolio_manager_set", {
      sessionId: "pm-quick",
      onlyIfNoLiveManager: true,
    });
    expect(mocks.ensureStarted).toHaveBeenCalledWith("pm-quick", "tab-quick");
    expect(mocks.sendToPortfolioManager).toHaveBeenCalledWith(
      "pm-quick",
      "tab-quick",
      PORTFOLIO_MANAGER_STARTER_PROMPT,
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(getWorkstreamReports().portfolioManagerSessionId).toBe("pm-quick");
  });

  it("creates a Portfolio Manager project session when projectPath is provided", async () => {
    const created = makeSession("pm-proj", "tab-proj");
    mocks.listHarnesses.mockResolvedValue([{ id: "claude", available: true }]);
    mocks.createSession.mockResolvedValue(created);
    mocks.ensureStarted.mockResolvedValue(undefined);
    mocks.sendToPortfolioManager.mockResolvedValue({ delivered: true });
    mocks.invoke.mockResolvedValue({
      portfolioManagerSessionId: "pm-proj",
      reports: {},
    });

    const session = await createPortfolioManagerThread("/workspace/project");
    expect(session.id).toBe("pm-proj");
    expect(mocks.createSession).toHaveBeenCalledWith({
      projectPath: "/workspace/project",
      cwd: "/workspace/project",
      title: "Portfolio Manager",
      useWorktree: false,
      onMain: true,
      tab: { harness: "claude", permissionMode: FIRST_RUN_PERMISSION_MODE },
    });
    expect(mocks.invoke).toHaveBeenCalledWith("workstreams_portfolio_manager_set", {
      sessionId: "pm-proj",
      onlyIfNoLiveManager: true,
    });
    expect(mocks.sendToPortfolioManager).toHaveBeenCalledWith(
      "pm-proj",
      "tab-proj",
      PORTFOLIO_MANAGER_STARTER_PROMPT,
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
