// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUsageHeatmap,
  buildVisualSnapshotDataUri,
  isOpenablePreviewUrl,
  summarizeQuotaPressure,
  usePreviewsSnapshots,
  useStatsResources,
  type PreviewsSnapshotsApi,
  type StatsResourcesApi,
} from "./use-stats-previews";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("PRO-643 pure helpers: heatmap matrix, quota pressure & preview URL guards", () => {
  it("builds a 7xN calendar heatmap matrix with intensity levels and streak count", () => {
    const matrix = buildUsageHeatmap(
      [
        { day: "2026-12-09", totalTokens: 2_000, claudeTokens: 2_000, codexTokens: 0 },
        { day: "2026-12-10", totalTokens: 6_000, claudeTokens: 4_000, codexTokens: 2_000 },
        { day: "2026-12-11", totalTokens: 10_000, claudeTokens: 7_000, codexTokens: 3_000 },
      ],
      { rangeEnd: "2026-12-11", weeks: 4 },
    );

    expect(matrix.weeks).toHaveLength(4);
    expect(matrix.weeks.every((col) => col.length === 7)).toBe(true);
    expect(matrix.maxDailyTokens).toBe(10_000);
    expect(matrix.totalTokens).toBe(18_000);
    expect(matrix.activeDays).toBe(3);
    expect(matrix.currentStreakDays).toBe(3);

    const flat = matrix.weeks.flat();
    expect(flat.find((c) => c.day === "2026-12-11")?.intensity).toBe(4);
    expect(flat.find((c) => c.day === "2026-12-10")?.intensity).toBe(3);
    expect(flat.find((c) => c.day === "2026-12-09")?.intensity).toBe(1);
    expect(flat.find((c) => c.day === "2026-12-12")?.inRange).toBe(false);
  });

  it("summarizes quota pressure and validates preview URLs and snapshot URIs", () => {
    const summary = summarizeQuotaPressure(
      [
        { agent: "claude", key: "5h", label: "5-hour", usedPercent: 86, resetsAt: 20_000, windowMinutes: 300, updatedAt: 10_000, stale: false, source: "api" },
        { agent: "codex", key: "daily", label: "Daily", usedPercent: 30, resetsAt: 50_000, windowMinutes: 1440, updatedAt: 10_000, stale: false, source: "api" },
      ],
      15_000,
    );
    expect(summary.status).toBe("near_limit");
    expect(summary.peakUsedPercent).toBe(86);
    expect(summary.nextResetInMs).toBe(5_000);

    expect(isOpenablePreviewUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isOpenablePreviewUrl("https://preview.terminalx.ai/app")).toBe(true);
    expect(isOpenablePreviewUrl("javascript:alert(1)")).toBe(false);
    expect(isOpenablePreviewUrl("file:///etc/passwd")).toBe(false);

    expect(
      buildVisualSnapshotDataUri({
        available: true,
        source: "browser",
        targetId: "t1",
        label: "Browser",
        mimeType: "image/jpeg",
        width: 800,
        height: 600,
        sizeBytes: 1024,
        capturedAt: "2026-12-11T00:00:00Z",
        truncated: false,
        inlineLimitBytes: 524288,
        dataBase64: "/9j/4AAQ",
        availableTargets: [],
        reason: null,
      }),
    ).toBe("data:image/jpeg;base64,/9j/4AAQ");

    expect(
      buildVisualSnapshotDataUri({
        available: true,
        source: "browser",
        targetId: "t1",
        label: "Browser",
        mimeType: "image/jpeg",
        width: 800,
        height: 600,
        sizeBytes: 900_000,
        capturedAt: "2026-12-11T00:00:00Z",
        truncated: true,
        inlineLimitBytes: 524288,
        dataBase64: null,
        availableTargets: [],
        reason: "Snapshot too large",
      }),
    ).toBeNull();
  });
});

describe("PRO-643 hooks: useStatsResources & usePreviewsSnapshots", () => {
  it("loads usage/quotas/resources, builds heatmap, and enforces Driver scope on killProcess", async () => {
    let scope: "driver" | "viewer" = "driver";
    const api: StatsResourcesApi = {
      hasStatsResources: vi.fn(async () => true),
      deviceScope: vi.fn(async () => scope),
      statsUsage: vi.fn(async () => ({
        totalTokens: 5000,
        estimatedCostUsd: 1.25,
        hasPartialCost: false,
        activeDays: 1,
        cacheShare: 0.5,
        newInputTokens: 2000,
        outputTokens: 1000,
        cacheTokens: 2000,
        reasoningTokens: 0,
        rangeStart: "2026-12-01",
        rangeEnd: "2026-12-11",
        updatedAt: 1000,
        daily: [{ day: "2026-12-11", totalTokens: 5000, claudeTokens: 5000, codexTokens: 0 }],
        providers: [],
      })),
      statusQuotas: vi.fn(async () => ({
        revision: 1,
        windows: [{ agent: "claude", key: "5h", label: "5-hour", usedPercent: 99, resetsAt: null, windowMinutes: 300, updatedAt: 1000, stale: false, source: "api" }],
        accounts: [],
        codex: null,
        claude: { lastSuccessAt: 1000, lastUpdatedAt: 1000, retryAt: null, error: null },
        codexRefresh: { lastSuccessAt: null, retryAt: null, error: null },
      })),
      statusResources: vi.fn<StatsResourcesApi["statusResources"]>(async () => ({
        sampledAt: 1000,
        totalCpuPercent: 12,
        totalMemoryMb: 512,
        host: { totalMemoryMb: 16384, availableMemoryMb: 8192, cores: 8 },
        app: { mainCpuPercent: 2, mainMemoryMb: 150, webviewCpuPercent: 3, webviewMemoryMb: 200, webviewProcessCount: 2 },
        processes: [
          {
            processId: "txp_orphan_1",
            kind: "stray",
            label: "Orphan shell",
            sessionId: null,
            sessionTitle: null,
            tabId: null,
            projectId: null,
            projectName: null,
            harness: null,
            orphaned: true,
            cpuPercent: 5,
            memoryMb: 64,
            childCount: 0,
            killRule: "idle",
          },
        ],
      })),
      statusKillProcess: vi.fn<StatsResourcesApi["statusKillProcess"]>(async ({ processId }) => ({
        ok: true,
        value: { processId, killed: true, confirmation: null },
      })),
    };

    let state!: ReturnType<typeof useStatsResources>;
    function Harness() {
      state = useStatsResources({ api, heatmapWeeks: 4 });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(state.supported).toBe(true);
    expect(state.heatmap?.totalTokens).toBe(5000);
    expect(state.quotaPressure.status).toBe("limited");
    expect(state.orphanedProcesses).toHaveLength(1);

    await act(async () => {
      await state.killProcess("txp_orphan_1", true);
    });
    expect(state.resources?.processes).toHaveLength(0);

    // Viewer cannot kill processes
    scope = "viewer";
    await act(async () => {
      await state.refresh();
    });
    const blocked = await state.killProcess("txp_other");
    expect(blocked).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("loads forwarded ports and remote visual snapshots and switches snapshot sources", async () => {
    const api: PreviewsSnapshotsApi = {
      hasPreviewsSnapshots: vi.fn(async () => true),
      portsList: vi.fn<PreviewsSnapshotsApi["portsList"]>(async () => ({
        sessionId: "s1",
        ports: [
          {
            id: "port-3000",
            port: 3000,
            localPort: 3000,
            protocol: "http",
            url: "http://127.0.0.1:3000",
            label: "vite",
            source: "listening",
            sessionId: "s1",
            state: "listening",
            processName: "node",
          },
        ],
      })),
      visualSnapshot: vi.fn<PreviewsSnapshotsApi["visualSnapshot"]>(async (params) => ({
        available: true,
        source: params?.source === "simulator" ? "simulator" : "browser",
        targetId: params?.source === "simulator" ? "ios-sim-1" : "browser-1",
        label: params?.source === "simulator" ? "iPhone 17 Pro" : "Preview Browser",
        mimeType: "image/png",
        width: 390,
        height: 844,
        sizeBytes: 2048,
        capturedAt: "2026-12-11T00:00:00Z",
        truncated: false,
        inlineLimitBytes: 524288,
        dataBase64: "iVBORw0K",
        availableTargets: [
          { source: "browser", targetId: "browser-1", label: "Preview Browser", hasFrame: true },
          { source: "simulator", targetId: "ios-sim-1", label: "iPhone 17 Pro", hasFrame: true },
        ],
        reason: null,
      })),
    };

    let state!: ReturnType<typeof usePreviewsSnapshots>;
    function Harness() {
      state = usePreviewsSnapshots({ api, sessionId: "s1" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(state.ports).toHaveLength(1);
    expect(state.snapshotDataUri).toBe("data:image/png;base64,iVBORw0K");
    expect(state.availableTargets).toHaveLength(2);

    await act(async () => {
      await state.selectSource("simulator", "ios-sim-1");
    });
    expect(state.selectedSource).toBe("simulator");
    expect(state.snapshot?.source).toBe("simulator");
  });
});
