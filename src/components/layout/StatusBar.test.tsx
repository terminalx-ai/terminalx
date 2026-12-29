import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { statusBar } from "@/lib/api";
import type { ResourceSnapshot, UsageSnapshot } from "@/lib/api";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { TooltipProvider } from "@/components/ui/tooltip";

const { openStats, refreshUsage, resetCodexUsage, sessionState, statusState } = vi.hoisted(() => ({
  openStats: vi.fn(),
  refreshUsage: vi.fn(),
  resetCodexUsage: vi.fn(async () => {}),
  sessionState: {
    harnesses: [
      { id: "claude", available: true },
      { id: "codex", available: true },
    ] as Array<{ id: string; available: boolean }>,
  },
  statusState: {
    settings: { visible: true, usage: true, resources: false, percent: "used" as "used" | "remaining", usageMode: "detailed" as "detailed" | "compact", usageRefreshMinutes: 1 },
    usage: { windows: [] } as UsageSnapshot,
    usageRefreshing: false,
    resources: { agentCount: 0, orphanCount: 0, rssBytes: null, pressure: null },
    resourcesAvailable: true,
    resourceGeneration: 0,
    resourceSample: null as ResourceSnapshot | null,
    resourcesRefreshing: false,
    ready: true,
  },
}));

vi.mock("@/lib/status", () => ({
  resourceGenerationIsCurrent: (generation: number) => statusState.resourcesAvailable && statusState.resourceGeneration === generation,
  refreshResourceSample: vi.fn(),
  refreshUsage,
  removeResourceOptimistically: vi.fn(),
  resetCodexUsage,
  setStatusSettings: vi.fn(),
  useStatus: () => statusState,
}));
vi.mock("@/lib/sessions", () => ({
  selectSession: vi.fn(),
  setActiveTab: vi.fn(),
  useSessionStore: () => sessionState,
}));
vi.mock("@/lib/statusPolling", () => ({ useResourceSampling: vi.fn() }));
const keepAwakeState = vi.hoisted(() => ({ holding: false, reasons: [] as string[] }));
vi.mock("@/lib/keepAwake", () => ({ useKeepAwake: () => keepAwakeState }));
const runtimeSwitch = vi.hoisted(() => ({ current: null as import("@/lib/localRuntime").RuntimeSwitch | null }));
vi.mock("@/lib/localRuntime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/localRuntime")>();
  return {
    bootLocalRuntime: vi.fn(async () => {}),
    replaceLocalRuntime: vi.fn(async () => {}),
    useRuntimeSwitch: () => runtimeSwitch.current,
    // RuntimeStatus words a refused handover with these (PRO-589).
    shownHandoverWait: actual.shownHandoverWait,
    handoverWaitText: actual.handoverWaitText,
  };
});

const { SidebarUsageButton, StatusBar } = await import("./StatusBar");

let statusBarWidth = 1_000;

class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback([{ target, contentRect: { width: statusBarWidth } } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-03T12:00:00.000Z"));
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  statusBarWidth = 1_000;
  keepAwakeState.holding = false;
  keepAwakeState.reasons = [];
  runtimeSwitch.current = null;
  sessionState.harnesses = [
    { id: "claude", available: true },
    { id: "codex", available: true },
  ];
  statusState.settings.visible = true;
  statusState.settings.percent = "used";
  statusState.settings.resources = false;
  statusState.resourcesAvailable = true;
  statusState.resourceGeneration = 0;
  statusState.resourceSample = null;
  statusState.settings.usageMode = "detailed";
  const now = Date.now();
  statusState.usage = {
    windows: [
      { agent: "claude", key: "five_hour", label: "5h", usedPercent: 12, resetsAt: now + (2 * 60 + 10) * 60_000, windowMinutes: 300, updatedAt: now, stale: false },
      { agent: "claude", key: "seven_day", label: "7d", usedPercent: 41, resetsAt: now + (5 * 24 + 6) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false },
      { agent: "claude", key: "fable_weekly", label: "Fable", usedPercent: 82, resetsAt: now + (4 * 24 + 2) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false },
      { agent: "codex", key: "five_hour", label: "5h", usedPercent: 23, resetsAt: now + (3 * 60 + 5) * 60_000, windowMinutes: 300, updatedAt: now, stale: false },
      { agent: "codex", key: "weekly", label: "weekly", usedPercent: 52, resetsAt: now + (6 * 24 + 4) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false },
    ],
    codex: {
      credits: { hasCredits: true, unlimited: false, balance: "1652.0941250000" },
      resetCredits: { availableCount: 1, nextExpiresAt: now + (17 * 24 + 14) * 60 * 60_000 },
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("status bar usage", () => {
  it("explains provider backoff beside manual Refresh", () => {
    statusState.usage.claude = { retryAt: Date.now() + 60_000, revalidateAt: Date.now() + 60_000, error: "Rate limited" };
    render(<StatusBar />);
    fireEvent.click(screen.getByRole("button", { name: /Claude 5h/ }));
    expect(screen.getByRole("status").textContent).toBe("Claude refresh paused · retry in 1mRate limited");
    expect(screen.getByRole("button", { name: "Refresh usage" })).toBeTruthy();
  });

  it("tells last known usage from current in the details: last refresh, pause and failure", () => {
    const now = Date.now();
    statusState.usage.claude = { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now - 30_000 };
    statusState.usage.codexRefresh = { retryAt: now + 4 * 60_000, error: "read Codex rate limits: timed out", lastSuccessAt: now - 12 * 60_000 };
    const codexWindows = () => statusState.usage.windows.filter((window) => window.agent === "codex");
    for (const window of codexWindows()) window.updatedAt = now - 12 * 60_000;
    for (const window of statusState.usage.windows) if (window.agent === "claude") window.updatedAt = now - 30_000;
    const view = render(<StatusBar />);
    fireEvent.click(screen.getByRole("button", { name: /Claude 5h/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    // Only the provider that is failing is called out beside Refresh.
    expect(screen.getByRole("status").textContent).toBe("Codex refresh paused · retry in 4mTimed out");
    // The raw error stays on the notice, for whoever needs it.
    expect(within(screen.getByRole("status")).getByTitle("read Codex rate limits: timed out")).toBeTruthy();

    fireEvent.click(within(popover).getByRole("button", { name: /^Claude, / }));
    const freshness = () => document.querySelector("[data-usage-freshness]") as HTMLElement;
    expect(freshness().textContent).toBe("Last refreshed just now");

    fireEvent.click(within(popover).getByRole("button", { name: /^Codex, / }));
    expect(freshness().textContent).toBe("Last refreshed 12m agoRefresh paused; retry in 4m. Showing last known usage.");
    // The values themselves stay; nothing is blanked or zeroed by a failure.
    expect(document.querySelector('[data-usage-detail="codex"]')!.textContent).toContain("52% used");

    // Backoff over but the last attempt still failed.
    statusState.usage.codexRefresh = { retryAt: null, error: "read Codex rate limits: timed out", lastSuccessAt: now - 12 * 60_000 };
    view.rerender(<StatusBar />);
    expect(freshness().textContent).toBe("Last refreshed 12m agoLast refresh failed. Showing last known usage.");

    // Values that arrived after the last good refresh are not "last known".
    codexWindows()[0].updatedAt = now - 2 * 60_000;
    view.rerender(<StatusBar />);
    expect(freshness().textContent).toBe("Last refreshed 2m agoLast refresh failed.");

    // Recovered.
    for (const window of codexWindows()) window.updatedAt = now;
    statusState.usage.codexRefresh = { retryAt: null, error: null, lastSuccessAt: now };
    view.rerender(<StatusBar />);
    expect(freshness().textContent).toBe("Last refreshed just now");
    expect(screen.queryByRole("status")).toBeNull();

  });

  it("marks the expired session honestly on every surface without inventing zero", async () => {
    const session = statusState.usage.windows[0];
    session.usedPercent = 100;
    session.resetsAt = Date.now() + 1_000;
    session.updatedAt = Date.now() - 5 * 60_000;
    const view = render(<StatusBar />);
    fireEvent.click(screen.getByRole("button", { name: /Claude 5h 100% used/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    fireEvent.click(within(popover).getByRole("button", { name: /Claude, Next reset/ }));
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    const bar = view.container.querySelector('[data-usage-agent="claude"]') as HTMLElement;
    expect(bar.textContent).toContain("expired");
    expect(bar.textContent).toContain("100% used");
    expect(within(popover).getByRole("button", { name: /Claude, Window expired/ })).toBeTruthy();
    const detail = document.querySelector('[data-usage-detail="claude"]') as HTMLElement;
    expect(within(detail).getByText(/Window expired/)).toBeTruthy();
    expect(within(detail).getByText("Updated 5m ago")).toBeTruthy();
    expect(detail.textContent).not.toContain("Resets in now");
    session.usedPercent = 1;
    session.resetsAt = Date.now() + 5 * 60 * 60_000;
    session.updatedAt = Date.now();
    view.rerender(<StatusBar />);
    expect(bar.textContent).toContain("1% used");
    expect(bar.textContent).not.toContain("100%");
    const row = within(popover).getByRole("button", { name: /Claude, Next reset/ });
    expect(row.textContent).toContain("1%");
    expect(row.textContent).toContain("41%");
    expect(row.textContent).toContain("82%");
    expect(within(detail).getByText("Session").parentElement?.textContent).toContain("1% used");
    expect(detail.textContent).not.toContain("Window expired");
  });

  // #772: the window held a runtime's snapshot for 19 hours, red and current-looking, because nothing replaced it.
  it("ages a held Codex snapshot to last known with no new one, alike in the bar and the popover", async () => {
    const now = Date.now();
    const codexWindows = statusState.usage.windows.filter((window) => window.agent === "codex");
    for (const window of codexWindows) window.updatedAt = now - 29 * 60_000;
    codexWindows.find((window) => window.key === "weekly")!.usedPercent = 87;
    statusState.usage.codexRefresh = { retryAt: null, error: null, lastSuccessAt: now - 29 * 60_000 };
    const view = render(<StatusBar />);
    const bar = view.container.querySelector('[data-usage-agent="codex"]') as HTMLElement;
    const barMeter = () => bar.querySelector("[data-usage-meter] i")!.className;
    expect(bar.textContent).toBe("23% used3h 5m·87% used6d 4h");
    expect(barMeter()).toContain("bg-destructive");
    fireEvent.click(screen.getByRole("button", { name: /Codex 5h/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    const row = within(popover).getByRole("button", { name: /^Codex, / });
    fireEvent.click(row);
    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
    const weekly = () => within(detail).getByText("Weekly").parentElement as HTMLElement;
    expect(weekly().textContent).toContain("87% used");
    expect(detail.textContent).not.toContain("last known");
    expect(within(row).queryByText("Last known")).toBeNull();

    // Two minutes on it was updated 31 minutes ago, and no snapshot has come since.
    await act(async () => vi.advanceTimersByTimeAsync(2 * 60_000));
    expect(bar.textContent).toBe("23% used5h stale·87% used7d stale");
    expect(within(bar).getAllByLabelText("Stale usage data")).toHaveLength(2);
    expect(barMeter()).toContain("bg-muted-foreground/45");
    expect(barMeter()).not.toContain("bg-destructive");
    expect(within(row).getByText("Last known")).toBeTruthy();
    expect(weekly().textContent).toContain("87% used (last known)");
    expect(weekly().textContent).toContain("Updated 31m ago");
    expect(weekly().querySelector(".h-full")!.className).toContain("bg-muted-foreground/45");
    expect((detail.querySelector("[data-usage-freshness]") as HTMLElement).textContent).toBe("Last refreshed 31m ago");
  });

  it("reads a Codex window past its reset as expired, never 100% used · Resets in now", async () => {
    const now = Date.now();
    const weekly = statusState.usage.windows.find((window) => window.agent === "codex" && window.key === "weekly")!;
    Object.assign(weekly, { usedPercent: 100, resetsAt: now + 1_000, updatedAt: now - 5 * 60_000 });
    const view = render(<StatusBar />);
    fireEvent.click(screen.getByRole("button", { name: /Codex 7d 100% used, resets <1m/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    fireEvent.click(within(popover).getByRole("button", { name: /^Codex, Next reset in <1m/ }));
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    const bar = view.container.querySelector('[data-usage-agent="codex"]') as HTMLElement;
    expect(bar.textContent).toContain("100% used7d expired");
    expect(bar.querySelector("[data-usage-meter] i")!.className).toContain("bg-muted-foreground/45");
    expect(screen.getByRole("button", { name: /Codex 7d 100% used, window expired; awaiting update/ })).toBeTruthy();
    expect(within(popover).getByRole("button", { name: /^Codex, Window expired — awaiting update/ })).toBeTruthy();
    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
    const row = within(detail).getByText("Weekly").parentElement as HTMLElement;
    expect(row.textContent).toContain("100% used (last known)");
    expect(row.textContent).toContain("Window expired — awaiting update");
    expect(row.textContent).toContain("Updated 5m ago");
    expect(detail.textContent).not.toContain("Resets in now");
  });

  it("renders one brand mark, a meter, and N% used per window in the full tier", () => {
    const { container } = render(<StatusBar />);

    const claude = container.querySelector('[data-usage-agent="claude"]');
    const codex = container.querySelector('[data-usage-agent="codex"]');
    expect(claude).not.toBeNull();
    expect(codex).not.toBeNull();

    const claudeSegment = within(claude as HTMLElement);
    expect(claude?.querySelector('[data-agent-id="claude"]')).not.toBeNull();
    expect(claude?.querySelector('[data-usage-meter="fable_weekly"] i')?.className).toContain("bg-destructive");
    expect((claude?.querySelector("[data-usage-meter] i") as HTMLElement).style.width).toBe("82%");
    expect(claudeSegment.queryByText("Claude")).toBeNull();
    expect(claudeSegment.getByText("12% used")).toBeTruthy();
    expect(claudeSegment.getByText("2h 10m")).toBeTruthy();
    expect(claudeSegment.getByText("41% used")).toBeTruthy();
    expect(claudeSegment.getByText("5d 6h")).toBeTruthy();
    expect(claudeSegment.getByText("82% used")).toBeTruthy();
    expect(claudeSegment.getByText("Fable")).toBeTruthy();
    expect(claudeSegment.queryByText("4d 2h")).toBeNull();
    expect(claude?.textContent).toBe("12% used2h 10m·41% used5d 6h·82% usedFable");

    const codexSegment = within(codex as HTMLElement);
    expect(codex?.querySelector('[data-agent-id="codex"]')).not.toBeNull();
    expect(codexSegment.queryByText("Codex")).toBeNull();
    expect(codexSegment.queryByText("pro", { exact: false })).toBeNull();
    expect(codexSegment.queryByText("weekly", { exact: false })).toBeNull();
    expect(codexSegment.getByText("23% used")).toBeTruthy();
    expect(codexSegment.getByText("3h 5m")).toBeTruthy();
    expect(codexSegment.getByText("52% used")).toBeTruthy();
    expect(codexSegment.getByText("6d 4h")).toBeTruthy();
  });

  it("shows a Codex account with one weekly limit as a single entry", () => {
    const now = Date.now();
    statusState.usage.windows = statusState.usage.windows.filter((window) => window.agent !== "codex");
    statusState.usage.windows.push(
      { agent: "codex", key: "weekly", label: "weekly", usedPercent: 83, resetsAt: now + (2 * 24 + 5) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false },
    );
    const { container, getByRole } = render(<StatusBar />);

    const codex = container.querySelector('[data-usage-agent="codex"]') as HTMLElement;
    expect(codex.querySelectorAll("[data-usage-window]")).toHaveLength(1);
    expect(codex.textContent).toBe("83% used2d 5h");
    expect(codex.querySelector("[data-usage-meter] i")?.className).toContain("bg-destructive");
    expect(getByRole("button", { name: /Codex 7d 83% used, resets 2d 5h/ })).toBeTruthy();
  });

  it("uses Fable as the tightest compact window with the remaining preference", () => {
    statusBarWidth = 800;
    statusState.settings.percent = "remaining";
    const { container, getByRole } = render(<StatusBar />);

    expect(container.querySelector("[data-status-bar]")?.getAttribute("data-tier")).toBe("compact");
    const claude = container.querySelector('[data-usage-agent="claude"]');
    const claudeSegment = within(claude as HTMLElement);
    expect(claudeSegment.getByText("18% remaining")).toBeTruthy();
    expect(claudeSegment.getByText("Fable")).toBeTruthy();
    expect(claudeSegment.queryByText("88% remaining")).toBeNull();
    expect((claude?.querySelector("[data-usage-meter] i") as HTMLElement).style.width).toBe("18%");
    expect(getByRole("button", { name: /Claude Fable 18% remaining, resets 4d 2h/ })).toBeTruthy();
  });

  it("keeps Fable in the icon-only tier's accessible usage summary", () => {
    statusBarWidth = 400;
    const { container, getByRole } = render(<StatusBar />);

    expect(container.querySelector("[data-status-bar]")?.getAttribute("data-tier")).toBe("icon");
    const claude = container.querySelector('[data-usage-agent="claude"]');
    expect(claude?.querySelectorAll("[data-usage-window]")).toHaveLength(0);
    expect(claude?.querySelector("[data-usage-meter] i")?.className).toContain("bg-destructive");
    expect(getByRole("button", { name: /Claude Fable 82% used, resets 4d 2h/ })).toBeTruthy();
  });

  it("opens the full stats view from the usage popover footer", () => {
    render(<StatusBar onOpenUsageDetails={openStats} />);
    fireEvent.click(screen.getByRole("button", { name: /Claude 5h 12% used/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open usage" }));
    expect(openStats).toHaveBeenCalledOnce();
  });

  it("shows one detailed row per agent and opens every window in its detail panel", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(popover).not.toBeNull();
    expect(within(popover).getByRole("radiogroup", { name: "Usage layout" })).toBeTruthy();
    const claudeRow = within(popover).getByRole("button", { name: "Claude, Next reset in 2h 10m" });
    expect(within(claudeRow).getByText("5h")).toBeTruthy();
    expect(within(claudeRow).getByText("7d")).toBeTruthy();
    expect(within(claudeRow).getByText("Fable")).toBeTruthy();

    fireEvent.click(claudeRow);
    const detail = document.querySelector('[data-usage-detail="claude"]') as HTMLElement;
    expect(within(detail).getAllByText("Updated just now")[0]).toBeTruthy();
    expect(within(detail).getByText("Session")).toBeTruthy();
    expect(within(detail).getByText("Weekly")).toBeTruthy();
    expect(within(detail).getByText("Fable")).toBeTruthy();
    expect(within(detail).getByText("82% used")).toBeTruthy();
  });

  // The popover ground is opaque in every mode, glass included (src/styles/glass.test.ts).
  it("uses the opaque popover surface for the usage popover, agent details, and reset confirmation", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Codex 5h 23% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(popover.className).toContain("bg-popover");
    fireEvent.click(within(popover).getByRole("button", { name: "Codex, Next reset in 3h 5m" }));

    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
    expect(detail.className).toContain("bg-popover");
    fireEvent.click(within(detail).getByRole("button", { name: "Reset now" }));

    expect(getByRole("dialog", { name: "Reset Codex limits?" }).className).toContain("bg-popover");
  });

  it("omits reset copy for a window without a reset timestamp", () => {
    statusState.settings.usageMode = "compact";
    const fable = statusState.usage.windows.find((window) => window.key === "fable_weekly");
    if (fable) fable.resetsAt = null;
    const { getByRole } = render(<StatusBar />);

    const trigger = getByRole("button", { name: /Claude Fable 82% used/ });
    expect(trigger.getAttribute("aria-label")).not.toContain("resets Fable");
    fireEvent.click(trigger);

    const row = document.querySelector('[data-usage-compact-agent="claude"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("82%");
    expect(row.textContent).not.toContain("Resets");
    fireEvent.click(row);
    const detail = document.querySelector('[data-usage-detail="claude"]') as HTMLElement;
    expect(within(detail).getByText("Fable").parentElement?.textContent).not.toContain("Resets in");
  });

  it("gives every Detailed row its own reset and heads the card with the soonest one", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    const claudeRow = within(popover).getByRole("button", { name: "Claude, Next reset in 2h 10m" });
    expect(claudeRow.textContent).toContain("Next reset in 2h 10m");
    expect(claudeRow.textContent).not.toContain("Resets in");
    const resets = Array.from(claudeRow.querySelectorAll<HTMLElement>("[data-usage-row-reset]"));
    expect(resets.map((cell) => [cell.dataset.usageRowReset, cell.textContent])).toEqual([
      ["five_hour", "2h 10m"],
      ["seven_day", "5d 6h"],
      ["fable_weekly", "4d 2h"],
    ]);
    for (const cell of resets) expect(cell.className).toMatch(/text-2xs.*tabular-nums|tabular-nums.*text-2xs/);
    expect(resets[0].className).toContain("text-right");
    expect(resets[0].className).toContain("truncate");
    expect(claudeRow.querySelector(".grid")?.className).toContain("grid-cols-[");
    expect((claudeRow.querySelector(".grid")?.className.match(/grid-cols-\[([^\]]+)\]/)?.[1] ?? "").split("_")).toHaveLength(4);
  });

  it("leaves a Detailed row's reset cell empty when it has usage but no reset", () => {
    const fable = statusState.usage.windows.find((window) => window.key === "fable_weekly");
    if (fable) fable.resetsAt = null;
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const cell = document.querySelector('[data-usage-row-reset="fable_weekly"]') as HTMLElement;
    expect(cell).not.toBeNull();
    expect(cell.textContent).toBe("");
  });

  it("keeps Compact rows free of per-window reset cells", () => {
    statusState.settings.usageMode = "compact";
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude Fable 82% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(popover.querySelector("[data-usage-row-reset]")).toBeNull();
    expect(within(popover).getByRole("button", { name: "Claude, Resets in 4d 2h" })).toBeTruthy();
  });

  it("scrolls the card in an inner wrapper so the agent details are never clipped", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(popover.className).not.toMatch(/(^|\s)overflow-y-auto/);
    expect(popover.className).not.toMatch(/(^|\s)overflow-(auto|scroll|hidden)/);
    const scroller = popover.querySelector("[data-usage-scroll]") as HTMLElement;
    expect(scroller).not.toBeNull();
    expect(scroller.className).toContain("overflow-y-auto");
    expect(scroller.className).toContain("overflow-x-hidden");
    expect(scroller.className).toContain("max-h-[");

    fireEvent.click(within(popover).getByRole("button", { name: "Claude, Next reset in 2h 10m" }));
    const detail = document.querySelector('[data-usage-detail="claude"]') as HTMLElement;
    expect(detail).not.toBeNull();
    expect(scroller.contains(detail)).toBe(false);
    expect(detail.parentElement).toBe(popover);
    expect(detail.className).toContain("absolute");
    expect(detail.getAttribute("data-usage-detail-side")).toBe("right");
    expect(detail.className).toContain("left-[calc(100%+6px)]");
    expect(detail.className).toContain("max-[760px]:static");
  });

  it("flips the agent details to the left when there is no room on the right, and back on resize", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    const rect = { left: 700, right: 1080, top: 200, bottom: 600, width: 380, height: 400, x: 700, y: 200 };
    popover.getBoundingClientRect = () => ({ ...rect, toJSON: () => rect }) as DOMRect;
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    try {
      fireEvent.click(within(popover).getByRole("button", { name: "Claude, Next reset in 2h 10m" }));
      const detail = document.querySelector('[data-usage-detail="claude"]') as HTMLElement;
      expect(detail.getAttribute("data-usage-detail-side")).toBe("left");
      expect(detail.className).toContain("right-[calc(100%+6px)]");
      expect(detail.className).not.toContain("left-[calc(100%+6px)]");

      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
      act(() => { window.dispatchEvent(new Event("resize")); });
      expect(detail.getAttribute("data-usage-detail-side")).toBe("right");
      expect(detail.className).toContain("left-[calc(100%+6px)]");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });

  it("hides empty OAuth windows while keeping every data-bearing window", () => {
    const now = Date.now();
    statusState.usage.windows.push(
      { agent: "claude", key: "nimbus_quill", label: "Nimbus Quill", usedPercent: 0, resetsAt: null, windowMinutes: null, updatedAt: now, stale: false },
      { agent: "claude", key: "spend", label: "Spend", usedPercent: 0, resetsAt: null, windowMinutes: null, updatedAt: now, stale: false },
      { agent: "claude", key: "sonnet_weekly", label: "Sonnet", usedPercent: 17, resetsAt: null, windowMinutes: 10_080, updatedAt: now, stale: false },
    );
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(within(popover).queryByText("Nimbus Quill")).toBeNull();
    expect(within(popover).queryByText("Spend")).toBeNull();
    expect(within(popover).getByText("Fable")).toBeTruthy();
    expect(within(popover).getByText("Sonnet")).toBeTruthy();
  });

  it("shows Codex credits and reset availability without combining its windows", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Codex 5h 23% used/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    fireEvent.click(within(popover).getByRole("button", { name: "Codex, Next reset in 3h 5m" }));

    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
    expect(within(detail).getByText("1,652.09")).toBeTruthy();
    expect(within(detail).getByText("1 rate-limit reset available")).toBeTruthy();
    expect(within(detail).getByText("Expires in 17d 14h")).toBeTruthy();
    expect(within(detail).getByText("Reset now")).toBeTruthy();
  });

  it("lists one compact row per agent showing only its tightest window", () => {
    statusState.settings.usageMode = "compact";
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Claude 5h 12% used/ }));

    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    expect(popover.querySelectorAll("[data-usage-compact-agent]")).toHaveLength(2);
    const claudeRow = within(popover).getByRole("button", { name: "Claude, Resets in 4d 2h" });
    expect(within(claudeRow).getByText("82%").className).toContain("text-destructive");
    expect(within(claudeRow).queryByText("5h")).toBeNull();
    expect(within(claudeRow).queryByText("7d")).toBeNull();
    expect(within(claudeRow).queryByText("Fable")).toBeNull();
    const codexRow = within(popover).getByRole("button", { name: "Codex, Resets in 6d 4h" });
    expect(within(codexRow).getByText("52%")).toBeTruthy();
    expect(popover.textContent).not.toContain("pro");

    fireEvent.click(claudeRow);
    expect(document.querySelector('[data-usage-detail="claude"]')).not.toBeNull();
  });

  it("shows one window per agent in the bar when Compact is chosen at full width", () => {
    statusState.settings.usageMode = "compact";
    const { container } = render(<StatusBar />);

    expect(container.querySelector("[data-status-bar]")?.getAttribute("data-tier")).toBe("full");
    const claudeSegment = within(container.querySelector('[data-usage-agent="claude"]') as HTMLElement);
    expect(claudeSegment.getByText("82% used")).toBeTruthy();
    expect(claudeSegment.getByText("Fable")).toBeTruthy();
    expect(claudeSegment.queryByText("12% used")).toBeNull();
    expect(claudeSegment.queryByText("41% used")).toBeNull();
    const codexSegment = within(container.querySelector('[data-usage-agent="codex"]') as HTMLElement);
    expect(codexSegment.getByText("52% used")).toBeTruthy();
    expect(codexSegment.getByText("6d 4h")).toBeTruthy();
    expect(codexSegment.queryByText("23% used")).toBeNull();
  });

  it("keeps Codex per-model sub-limits out of the bar and both popover lists", () => {
    const now = Date.now();
    statusState.usage.windows.push(
      { agent: "codex", key: "codex_bengalfox_five_hour", label: "GPT-5.3-Codex-Spark 5h", usedPercent: 97, resetsAt: now + 60 * 60_000, windowMinutes: 300, updatedAt: now, stale: false },
      { agent: "codex", key: "codex_bengalfox_weekly", label: "GPT-5.3-Codex-Spark weekly", usedPercent: 9, resetsAt: now + 7 * 24 * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false },
    );
    const { container, getByRole } = render(<StatusBar />);

    const codexSegment = container.querySelector('[data-usage-agent="codex"]') as HTMLElement;
    expect(codexSegment.textContent).not.toContain("GPT-5.3-Codex-Spark");
    expect(codexSegment.querySelectorAll("[data-usage-window]")).toHaveLength(2);
    expect(getByRole("button", { name: /Codex 5h 23% used/ }).getAttribute("aria-label")).not.toContain("97%");

    fireEvent.click(getByRole("button", { name: /Codex 5h 23% used/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    const codexRow = within(popover).getByRole("button", { name: "Codex, Next reset in 3h 5m" });
    expect(codexRow.textContent).not.toContain("GPT-5.3-Codex-Spark");
    expect(codexRow.textContent).not.toContain("97%");
    fireEvent.click(codexRow);
    expect((document.querySelector('[data-usage-detail="codex"]') as HTMLElement).textContent).not.toContain("GPT-5.3-Codex-Spark");
  });

  it("confirms before asking the backend to consume a Codex reset", () => {
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Codex 5h 23% used/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    fireEvent.click(within(popover).getByRole("button", { name: "Codex, Next reset in 3h 5m" }));
    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;

    fireEvent.click(within(detail).getByRole("button", { name: "Reset now" }));
    expect(resetCodexUsage).not.toHaveBeenCalled();
    const dialog = getByRole("dialog", { name: "Reset Codex limits?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset now" }));
    expect(resetCodexUsage).toHaveBeenCalledOnce();
  });

  it("keeps a failed Codex reset in the confirmation with its error", async () => {
    resetCodexUsage.mockRejectedValueOnce(new Error("The reset could not be used."));
    const { getByRole } = render(<StatusBar />);
    fireEvent.click(getByRole("button", { name: /Codex 5h 23% used/ }));
    const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
    fireEvent.click(within(popover).getByRole("button", { name: "Codex, Next reset in 3h 5m" }));
    const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
    fireEvent.click(within(detail).getByRole("button", { name: "Reset now" }));
    const dialog = getByRole("dialog", { name: "Reset Codex limits?" });

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Reset now" }));
    });
    expect(within(dialog).getByRole("alert").textContent).toBe("The reset could not be used.");
  });

  describe("#729: refreshes that change nothing, windows not started, refused live usage", () => {
    const HOUR = 60 * 60_000;
    const claudeWindow = (key: string) => statusState.usage.windows.find((window) => window.agent === "claude" && window.key === key)!;
    const openDetail = (agent: "Claude" | "Codex") => {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`${agent} 5h`) }));
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      fireEvent.click(within(popover).getByRole("button", { name: new RegExp(`^${agent}, `) }));
      return document.querySelector(`[data-usage-detail="${agent.toLowerCase()}"]`) as HTMLElement;
    };

    it("shows a 5-hour window not yet started as 0% with no countdown, not an expired one awaiting update", () => {
      const now = Date.now();
      Object.assign(claudeWindow("five_hour"), { usedPercent: 0, resetsAt: null, updatedAt: now, source: "oauth" });
      const { container } = render(<StatusBar />);
      const bar = container.querySelector('[data-usage-agent="claude"]') as HTMLElement;
      expect(bar.querySelector('[data-usage-window="5h"]')?.textContent).toBe("0% used");
      expect(bar.textContent).not.toContain("expired");
      const detail = openDetail("Claude");
      const session = within(detail).getByText("Session").parentElement as HTMLElement;
      expect(session.textContent).toBe("Session0% usedUpdated just now");
      expect(detail.textContent).not.toContain("awaiting update");
      expect(detail.textContent).not.toContain("last known");
    });

    it("says a refresh that replaced nothing was only a check, and why each window was kept", () => {
      const now = Date.now();
      for (const window of statusState.usage.windows) if (window.agent === "claude") window.updatedAt = now - 7 * HOUR;
      claudeWindow("five_hour").updatedAt = now - 19 * HOUR;
      statusState.usage.claude = {
        retryAt: null, revalidateAt: null, error: null,
        lastSuccessAt: now - 10_000,
        lastUpdatedAt: now - 7 * HOUR,
        refused: [
          { key: "seven_day", label: "7d", reason: "earlierWindow" },
          { key: "fable_weekly", label: "Fable", reason: "noDeadline" },
          // A newer turn already replaced it: nothing to explain.
          { key: "five_hour", label: "5h", reason: "olderObservation" },
        ],
      };
      const view = render(<StatusBar />);
      const detail = openDetail("Claude");
      const freshness = () => detail.querySelector("[data-usage-freshness]") as HTMLElement;
      expect(freshness().textContent).toBe(
        "Last refreshed 7h ago"
        + "Checked just now · no newer usage"
        + "7d kept: the reply's reset time is earlier than the shown window's"
        + "Fable kept: the reply had no reset time while the shown window runs",
      );
      expect(freshness().textContent).not.toContain("Last refreshed just now");

      // A turn since then replaced the 7d window: its old refusal no longer applies.
      claudeWindow("seven_day").updatedAt = now - 5_000;
      view.rerender(<StatusBar />);
      expect(freshness().textContent).toBe("Last refreshed just nowFable kept: the reply had no reset time while the shown window runs");

      // A runtime from before #729 sends no lastUpdatedAt: every answer counted as an update there.
      statusState.usage.claude = { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now - 10_000 };
      claudeWindow("seven_day").updatedAt = now - 7 * HOUR;
      view.rerender(<StatusBar />);
      expect(freshness().textContent).toBe("Last refreshed just now");
    });

    it("puts live usage refused for an account mismatch on the card", () => {
      const now = Date.now();
      statusState.usage.claude = {
        retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now, lastUpdatedAt: now,
        liveRefused: { at: now - 3 * 60_000, reason: "launchMismatch" },
      };
      const view = render(<StatusBar />);
      const detail = openDetail("Claude");
      const notice = () => detail.querySelector("[data-usage-live-refused]");
      expect(notice()?.textContent).toBe(
        "Live usage from a turn was refused 3m ago: its tab started under a different Claude account than the one signed in now.",
      );
      statusState.usage.claude = { ...statusState.usage.claude, liveRefused: null };
      view.rerender(<StatusBar />);
      expect(notice()).toBeNull();
    });

    // #738: the reply came 30 s past the 5h deadline and still had that window.
    it("says a check that saw the window that just expired changed nothing, not that it refreshed just now", () => {
      const now = Date.now();
      for (const window of statusState.usage.windows) if (window.agent === "claude") window.updatedAt = now - 10 * 60_000;
      Object.assign(claudeWindow("five_hour"), { resetsAt: now - 30_000, stale: true, source: "oauth" });
      statusState.usage.claude = {
        retryAt: null, revalidateAt: now + 30_000, error: null,
        lastSuccessAt: now - 1_000,
        lastUpdatedAt: now - 10 * 60_000,
        refused: [{ key: "five_hour", label: "5h", reason: "endedWindow" }],
      };
      render(<StatusBar />);
      const detail = openDetail("Claude");
      const session = within(detail).getByText("Session").parentElement as HTMLElement;
      expect(session.textContent).toContain("Window expired — awaiting update");
      expect((detail.querySelector("[data-usage-freshness]") as HTMLElement).textContent).toBe(
        "Last refreshed 10m ago"
        + "Checked just now · no newer usage"
        + "5h kept: the reply still had the window that just expired",
      );
    });

    it("says a tab whose Claude account wasn't known at launch was refused for that, not for another account", () => {
      const now = Date.now();
      statusState.usage.claude = {
        retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now, lastUpdatedAt: now,
        liveRefused: { at: now - 60_000, reason: "launchUnknown" },
      };
      render(<StatusBar />);
      const notice = openDetail("Claude").querySelector("[data-usage-live-refused]") as HTMLElement;
      expect(notice.textContent).toBe("Live usage from a turn was refused 1m ago: the tab's Claude account wasn't known when it started.");
      expect(notice.textContent).not.toContain("different Claude account");
    });

    it("says when Codex was last refreshed when its button is inside the debounce, until it can fetch again", async () => {
      const now = Date.now();
      for (const window of statusState.usage.windows) if (window.agent === "codex") window.updatedAt = now - 2 * 60_000;
      statusState.usage.codexRefresh = {
        retryAt: null, error: null, lastSuccessAt: now - 2 * 60_000,
        skipped: { at: now, reason: "recent", nextAt: now + 3 * 60_000 },
      };
      render(<StatusBar />);
      fireEvent.click(screen.getByRole("button", { name: /Codex 5h/ }));
      const notice = screen.getByRole("status").querySelector("[data-usage-notice]") as HTMLElement;
      expect(notice.getAttribute("data-usage-notice")).toBe("info");
      expect(notice.textContent).toBe("Codex was refreshed 2m agoNext refresh available in 3m");
      await act(async () => vi.advanceTimersByTimeAsync(3 * 60_000 + 1));
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("says a press is waiting on a refresh already out, and leaves a retry pause to its own notice", () => {
      const now = Date.now();
      statusState.usage.claude = { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: now, skipped: { at: now, reason: "inFlight", nextAt: null } };
      statusState.usage.codexRefresh = {
        retryAt: now + 60_000, error: "read Codex rate limits: timed out", lastSuccessAt: now - 60_000,
        skipped: { at: now, reason: "retryPending", nextAt: now + 60_000 },
      };
      render(<StatusBar />);
      fireEvent.click(screen.getByRole("button", { name: /Claude 5h/ }));
      const notices = [...screen.getByRole("status").querySelectorAll("[data-usage-notice]")].map((notice) => notice.textContent);
      expect(notices).toEqual(["Claude usage is already refreshing", "Codex refresh paused · retry in 1mTimed out"]);
    });
  });

  describe("Antigravity usage", () => {
    const antigravityWindows = (now: number): UsageSnapshot["windows"] => [
      { agent: "antigravity", key: "gemini-5h", label: "Gemini · 5h", usedPercent: 34, resetsAt: now + (3 * 60 + 20) * 60_000, windowMinutes: 300, updatedAt: now, stale: false, source: "agy_cli" },
      { agent: "antigravity", key: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 65, resetsAt: now + (4 * 24 + 8) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false, source: "agy_cli" },
      { agent: "antigravity", key: "claude-gpt-5h", label: "Claude & GPT · 5h", usedPercent: 0, resetsAt: null, windowMinutes: 300, updatedAt: now, stale: false, source: "agy_cli" },
      { agent: "antigravity", key: "claude-gpt-weekly", label: "Claude & GPT · Weekly", usedPercent: 12, resetsAt: now + (5 * 24 + 1) * 60 * 60_000, windowMinutes: 10_080, updatedAt: now, stale: false, source: "agy_cli" },
    ];

    beforeEach(() => {
      resetExperimentalSettingsForTests();
    });
    afterEach(() => {
      resetExperimentalSettingsForTests();
    });

    it("hides Claude & GPT limits by default and shows Gemini 5h and 7-day reset countdowns like Claude and Codex", () => {
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: true },
        { id: "codex", available: true },
        { id: "antigravity", available: true },
      ];
      statusState.usage.windows.push(...antigravityWindows(now));

      const { container } = render(<StatusBar />);
      const agyBar = container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar).not.toBeNull();
      expect(agyBar.querySelector('[data-agent-id="antigravity"]')).not.toBeNull();
      expect(agyBar.querySelector('[data-usage-meter="gemini-weekly"] i')?.className).toContain("bg-warning");
      expect(agyBar.textContent).toBe("34% used3h 20m·65% used4d 8h");
      expect(agyBar.textContent).not.toContain("Claude & GPT");

      fireEvent.click(screen.getByRole("button", { name: /Antigravity Gemini · 5h 34% used, resets 3h 20m/ }));
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      const agyRow = within(popover).getByRole("button", { name: "Antigravity, Next reset in 3h 20m" });
      const cell = (key: string) => agyRow.querySelector(`[data-usage-row-reset="${key}"]`)?.textContent;
      expect(within(agyRow).getByText("Gemini · 5h")).toBeTruthy();
      expect(within(agyRow).getByText("Gemini · Weekly")).toBeTruthy();
      expect(within(agyRow).queryByText(/Claude & GPT/)).toBeNull();
      expect(cell("gemini-5h")).toBe("3h 20m");
      expect(cell("gemini-weekly")).toBe("4d 8h");

      fireEvent.click(agyRow);
      const detail = document.querySelector('[data-usage-detail="antigravity"]') as HTMLElement;
      expect(detail).not.toBeNull();
      expect(within(detail).getByText("Gemini · Weekly").parentElement?.textContent).toContain("Resets in 4d 8h");
      expect(within(detail).queryByText(/Claude & GPT/)).toBeNull();
    });

    it("shows Antigravity 7-day reset remaining time in compact mode when weekly is tightest", () => {
      const now = Date.now();
      statusState.settings.usageMode = "compact";
      sessionState.harnesses = [
        { id: "claude", available: false },
        { id: "codex", available: false },
        { id: "antigravity", available: true },
      ];
      statusState.usage = { windows: antigravityWindows(now) };

      const { container } = render(<StatusBar />);
      const agyBar = container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar.textContent).toBe("65% used4d 8h");
    });

    it("shows Claude & GPT limits alongside Gemini when experimental.antigravityClaudeGptLimits is enabled", () => {
      noteExperimentalSettings({ nativeCodex: false, antigravityClaudeGptLimits: true });
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: true },
        { id: "codex", available: true },
        { id: "antigravity", available: true },
      ];
      statusState.usage.windows.push(...antigravityWindows(now));

      const { container } = render(<StatusBar />);
      const agyBar = container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar).not.toBeNull();
      expect(agyBar.textContent).toBe("34% usedGemini · 5h 3h 20m·65% usedGemini · Weekly 4d 8h·0% usedClaude & GPT · 5h·12% usedClaude & GPT · Weekly 5d 1h");

      fireEvent.click(screen.getByRole("button", { name: /Antigravity Gemini · 5h 34% used, resets 3h 20m/ }));
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      const agyRow = within(popover).getByRole("button", { name: "Antigravity, Next reset in 3h 20m" });
      const cell = (key: string) => agyRow.querySelector(`[data-usage-row-reset="${key}"]`)?.textContent;
      expect(within(agyRow).getByText("Gemini · 5h")).toBeTruthy();
      expect(within(agyRow).getByText("Gemini · Weekly")).toBeTruthy();
      expect(within(agyRow).getByText("Claude & GPT · 5h")).toBeTruthy();
      expect(within(agyRow).getByText("Claude & GPT · Weekly")).toBeTruthy();
      expect(cell("gemini-5h")).toBe("3h 20m");
      expect(cell("gemini-weekly")).toBe("4d 8h");
      expect(cell("claude-gpt-5h")).toBe("Not used yet");
      expect(cell("claude-gpt-weekly")).toBe("5d 1h");

      fireEvent.click(agyRow);
      const detail = document.querySelector('[data-usage-detail="antigravity"]') as HTMLElement;
      expect(detail).not.toBeNull();
      expect(within(detail).getByText("Antigravity")).toBeTruthy();
      expect(within(detail).getByText("Gemini · 5h").parentElement?.textContent).toContain("34% used");
      expect(within(detail).getByText("Gemini · 5h").parentElement?.textContent).toContain("Resets in 3h 20m");
      const untouched = within(detail).getByText("Claude & GPT · 5h").parentElement as HTMLElement;
      expect(untouched.textContent).toContain("0% used");
      expect(untouched.textContent).not.toContain("Resets");
      expect(untouched.textContent).not.toContain("expired");
      expect(untouched.textContent).not.toContain("1970");
    });

    it("shows the usage cluster when Antigravity is the only installed agent, including untouched buckets", () => {
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: false },
        { id: "codex", available: false },
        { id: "antigravity", available: true },
      ];
      statusState.usage = {
        windows: [
          { agent: "antigravity", key: "gemini-5h", label: "Gemini · 5h", usedPercent: 0, resetsAt: null, windowMinutes: 300, updatedAt: now, stale: false, source: "agy_cli" },
          { agent: "antigravity", key: "3p-5h", label: "Claude & GPT · 5h", usedPercent: 0, resetsAt: null, windowMinutes: 300, updatedAt: now, stale: false, source: "agy_cli" },
        ],
      };

      const { container } = render(<StatusBar />);
      const agyBar = container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar).not.toBeNull();
      expect(agyBar.textContent).toBe("0% usedGemini · 5h");
      expect(agyBar.textContent).not.toContain("expired");
      expect(agyBar.textContent).not.toContain("stale");

      const trigger = screen.getByRole("button", { name: "Antigravity Gemini · 5h 0% used" });
      fireEvent.click(trigger);
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      const agyRow = within(popover).getByRole("button", { name: "Antigravity" });
      expect(agyRow.textContent).not.toContain("Resets");
      expect(agyRow.textContent).not.toContain("expired");
      expect(agyRow.textContent).not.toContain("1970");

      fireEvent.click(agyRow);
      const detail = document.querySelector('[data-usage-detail="antigravity"]') as HTMLElement;
      expect(detail.textContent).toContain("0% used");
      expect(detail.textContent).not.toContain("Resets");
      expect(detail.textContent).not.toContain("expired");
      expect(detail.textContent).not.toContain("1970");
    });

    it("surfaces Antigravity error, retry-paused, and skipped refresh notices beside its windows", async () => {
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: false },
        { id: "codex", available: false },
        { id: "antigravity", available: true },
      ];
      statusState.usage = {
        windows: antigravityWindows(now).map((window) => ({ ...window, updatedAt: now - 12 * 60_000 })),
        antigravityRefresh: {
          retryAt: now + 4 * 60_000,
          error: "read Antigravity usage: timed out",
          lastSuccessAt: now - 12 * 60_000,
        },
      };

      const view = render(<StatusBar />);
      fireEvent.click(screen.getByRole("button", { name: /Antigravity Gemini · 5h/ }));
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      expect(screen.getByRole("status").textContent).toBe("Antigravity refresh paused · retry in 4mTimed out");

      fireEvent.click(within(popover).getByRole("button", { name: /^Antigravity, / }));
      const freshness = () => document.querySelector('[data-usage-detail="antigravity"] [data-usage-freshness]') as HTMLElement;
      expect(freshness().textContent).toBe("Last refreshed 12m agoRefresh paused; retry in 4m. Showing last known usage.");

      // Error without active retry pause.
      statusState.usage.antigravityRefresh = {
        retryAt: null,
        error: "read Antigravity usage: timed out",
        lastSuccessAt: now - 12 * 60_000,
      };
      view.rerender(<StatusBar />);
      expect(screen.getByRole("status").textContent).toBe("Couldn't refresh Antigravity usageTimed out");
      expect(freshness().textContent).toBe("Last refreshed 12m agoLast refresh failed. Showing last known usage.");

      // Debounced / skipped refresh notice ticks down and clears when nextAt passes.
      statusState.usage.antigravityRefresh = {
        retryAt: null,
        error: null,
        lastSuccessAt: now - 2 * 60_000,
        skipped: { at: now, reason: "recent", nextAt: now + 3 * 60_000 },
      };
      view.rerender(<StatusBar />);
      const infoNotice = screen.getByRole("status").querySelector('[data-usage-notice="info"]') as HTMLElement;
      expect(infoNotice.textContent).toBe("Antigravity was refreshed 2m agoNext refresh available in 3m");
      await act(async () => vi.advanceTimersByTimeAsync(3 * 60_000 + 1));
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("does not display a stale '5h expired' badge on a freshly refreshed Antigravity window with a past resetsAt", () => {
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: false },
        { id: "codex", available: false },
        { id: "antigravity", available: true },
      ];
      statusState.usage = {
        windows: [
          {
            agent: "antigravity",
            key: "gemini-5h",
            label: "Gemini · 5h",
            usedPercent: 14,
            resetsAt: now - 5 * 60_000,
            windowMinutes: 300,
            updatedAt: now,
            stale: false,
            source: "agy_cli",
          },
        ],
      };

      const { container } = render(<StatusBar />);
      const agyBar = container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar.textContent).toBe("14% usedGemini · 5h");
      expect(agyBar.textContent).not.toContain("expired");
      expect(within(agyBar).queryByLabelText("Stale usage data")).toBeNull();

      const trigger = screen.getByRole("button", { name: "Antigravity Gemini · 5h 14% used" });
      fireEvent.click(trigger);
      const popover = document.querySelector("[data-usage-popover]") as HTMLElement;
      const agyRow = within(popover).getByRole("button", { name: "Antigravity" });
      expect(agyRow.textContent).not.toContain("Last known");
      expect(agyRow.textContent).not.toContain("expired");

      fireEvent.click(agyRow);
      const detail = document.querySelector('[data-usage-detail="antigravity"]') as HTMLElement;
      expect(detail.textContent).toContain("14% used");
      expect(detail.textContent).not.toContain("Window expired");
      expect(detail.textContent).not.toContain("Resets in now");
      expect(refreshUsage).not.toHaveBeenCalled();
    });

    it("automatically triggers refreshUsage once when an active Antigravity window crosses its reset deadline", async () => {
      const now = Date.now();
      sessionState.harnesses = [
        { id: "claude", available: false },
        { id: "codex", available: false },
        { id: "antigravity", available: true },
      ];
      const gemini = {
        agent: "antigravity" as const,
        key: "gemini-5h",
        label: "Gemini · 5h",
        usedPercent: 14,
        resetsAt: now + 1_000,
        windowMinutes: 300,
        updatedAt: now - 5 * 60_000,
        stale: false,
        source: "agy_cli",
      };
      statusState.usage = { windows: [gemini] };

      const view = render(<StatusBar />);
      expect(refreshUsage).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(1_001));
      expect(refreshUsage).toHaveBeenCalledTimes(1);

      // Re-rendering without a new snapshot does not spam refreshUsage.
      view.rerender(<StatusBar />);
      expect(refreshUsage).toHaveBeenCalledTimes(1);

      // Once the fresh snapshot lands, the bar clears the expired state cleanly.
      gemini.updatedAt = Date.now();
      view.rerender(<StatusBar />);
      const agyBar = view.container.querySelector('[data-usage-agent="antigravity"]') as HTMLElement;
      expect(agyBar.textContent).toBe("14% usedGemini · 5h");
      expect(agyBar.textContent).not.toContain("expired");
    });
  });
});

it("keeps the agent count in a sidebar too narrow for its word", async () => {
  const { SidebarStatus } = await import("./StatusBar");
  statusState.settings.resources = true;
  statusState.resources.agentCount = 3;
  render(<TooltipProvider><SidebarStatus /></TooltipProvider>);
  const button = screen.getByRole("button", { name: /3 live agents/ });
  expect(button.textContent).toBe("3 agents");
  const hides = (element: Element | null) => /@max-\[250px\]\/sidebar-footer:hidden/.test(element?.getAttribute("class") ?? "");
  // Only the word goes; the button and its number stay.
  expect(hides(within(button).getByText(/agents/, { selector: "span span" }))).toBe(true);
  for (let element: Element | null = button; element; element = element.parentElement) expect(hides(element)).toBe(false);
});

it("removes stale resource counts and kill rows on disconnect, then restores a fresh snapshot", () => {
  statusState.settings.resources = true;
  statusState.resources.agentCount = 7;
  statusState.resourceSample = {
    sampledAt: 1, totalCpuPercent: 0, totalRssBytes: 1024,
    host: { totalBytes: 8192, availableBytes: 4096, cores: 2 },
    app: { mainPid: 1, mainCpuPercent: 0, mainRssBytes: 1, webviewCpuPercent: 0, webviewRssBytes: 1, webviewProcessCount: 1 },
    processes: [{ paneId: "old-pane", tabId: null, tabTitle: "Old agent", sessionId: null, sessionTitle: null,
      projectPath: null, projectName: null, cwd: "/fixture", kind: "agent", harness: "claude", orphaned: false,
      pid: 42, cpuPercent: 0, rssBytes: 1024, childCount: 0, killRule: "idle" }],
  };
  const { rerender } = render(<TooltipProvider><StatusBar /></TooltipProvider>);
  fireEvent.click(screen.getByRole("button", { name: /7 live agents/ }));
  expect(screen.getByRole("button", { name: "Kill Old agent" })).toBeTruthy();
  // Deliberately retain the old payload: availability alone must hide authority.
  statusState.resourcesAvailable = false;
  rerender(<TooltipProvider><StatusBar /></TooltipProvider>);
  expect(screen.getByRole("button", { name: "Resources unavailable" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /live agents/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Kill Old agent" })).toBeNull();
  expect(screen.queryByText("No live tab or terminal processes.")).toBeNull();
  expect(screen.getByRole("button", { name: /^Claude 5h 12% used/ })).toBeTruthy();
  statusState.resourcesAvailable = true;
  statusState.resources.agentCount = 1;
  statusState.resourceSample = { ...statusState.resourceSample, processes: [] };
  rerender(<TooltipProvider><StatusBar /></TooltipProvider>);
  expect(screen.getByRole("button", { name: /1 live agents/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Kill Old agent" })).toBeNull();
});

function resourceFixture() {
  statusState.settings.resources = true;
  statusState.resources.agentCount = 1;
  statusState.resourceSample = {
    sampledAt: 1, totalCpuPercent: 0, totalRssBytes: 1024,
    host: { totalBytes: 8192, availableBytes: 4096, cores: 2 },
    app: { mainPid: 1, mainCpuPercent: 0, mainRssBytes: 1, webviewCpuPercent: 0, webviewRssBytes: 1, webviewProcessCount: 1 },
    processes: [{ paneId: "shell", tabId: null, tabTitle: "Shell", sessionId: null, sessionTitle: null,
      projectPath: null, projectName: null, cwd: "/fixture", kind: "shell", harness: null, orphaned: false,
      pid: 42, cpuPercent: 0, rssBytes: 1024, childCount: 0, killRule: "confirm" }],
  };
}
function delayedKill() {
  let resolve!: (value: Awaited<ReturnType<typeof statusBar.killResource>>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Awaited<ReturnType<typeof statusBar.killResource>>>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const resourceBar = () => <TooltipProvider><StatusBar /></TooltipProvider>;
function openResources() { fireEvent.click(screen.getByRole("button", { name: /1 live agents/ })); }

it.each(["before recovery", "after recovery"])("rejects a delayed pre-disconnect confirmation %s", async (timing) => {
  resourceFixture();
  const reply = delayedKill();
  const rpc = vi.spyOn(statusBar, "killResource").mockReturnValueOnce(reply.promise);
  const view = render(resourceBar());
  openResources();
  fireEvent.click(screen.getByRole("button", { name: "Kill Shell" }));
  statusState.resourcesAvailable = false;
  statusState.resourceGeneration++;
  view.rerender(resourceBar());
  const complete = () => act(async () => reply.resolve({ killed: false, confirmation: "Old permission" }));
  if (timing === "before recovery") await complete();
  statusState.resourcesAvailable = true;
  statusState.resourceSample = { ...statusState.resourceSample!, processes: [] };
  view.rerender(resourceBar());
  if (timing === "after recovery") await complete();
  expect(screen.queryByRole("dialog", { name: "Kill process?" })).toBeNull();
  expect(rpc.mock.calls).toEqual([["shell", false]]);
});

it.each(["confirmation", "error"])("does not let an old %s or finally clear a new request", async (outcome) => {
  resourceFixture();
  const old = delayedKill(); const fresh = delayedKill();
  const rpc = vi.spyOn(statusBar, "killResource").mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    .mockResolvedValue({ killed: true, confirmation: null });
  const view = render(resourceBar());
  openResources();
  fireEvent.click(screen.getByRole("button", { name: "Kill Shell" }));
  // Simulate batched unavailable/recovery: no rendered false state is required.
  statusState.resourceGeneration++;
  view.rerender(resourceBar());
  openResources();
  fireEvent.click(screen.getByRole("button", { name: "Kill Shell" }));
  await act(async () => {
    if (outcome === "error") old.reject(new Error("obsolete failure"));
    else old.resolve({ killed: false, confirmation: "obsolete confirmation" });
  });
  expect((screen.getByRole("button", { name: "Kill Shell" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/obsolete/)).toBeNull();
  expect(screen.queryByRole("dialog", { name: "Kill process?" })).toBeNull();
  await act(async () => fresh.resolve({ killed: false, confirmation: "Current permission" }));
  const dialog = screen.getByRole("dialog", { name: "Kill process?" });
  expect(within(dialog).getByText("Current permission")).toBeTruthy();
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Kill process" })));
  expect(rpc.mock.calls).toEqual([["shell", false], ["shell", false], ["shell", true]]);
});

it("distinguishes overview-only recovery from a sampled empty process list", () => {
  resourceFixture();
  const sample = statusState.resourceSample!;
  statusState.resourceSample = null;
  const view = render(resourceBar());
  openResources();
  expect(screen.getByText("Process details have not been sampled yet.")).toBeTruthy();
  expect(screen.queryByText("No live tab or terminal processes.")).toBeNull();
  statusState.resourceSample = { ...sample, processes: [] };
  view.rerender(resourceBar());
  expect(screen.getByText("No live tab or terminal processes.")).toBeTruthy();
  expect(screen.queryByText("Process details have not been sampled yet.")).toBeNull();
});

/** #696: an idle tab agent is stopped from here once confirmed, and is said to be stopped, not killed. */
it("asks before stopping an idle tab agent, and stops it once confirmed", async () => {
  resourceFixture();
  statusState.resourceSample!.processes = [{ paneId: "tab:t1", tabId: "t1", tabTitle: "Claude Code", sessionId: "s1", sessionTitle: "Review #590",
    projectPath: "/fixture", projectName: "fixture", cwd: "/fixture", kind: "agent", harness: "claude", orphaned: false,
    pid: 42, cpuPercent: 0, rssBytes: 512 * 1024 * 1024, childCount: 3, killRule: "stop" }];
  const rpc = vi.spyOn(statusBar, "killResource")
    .mockResolvedValueOnce({ killed: false, confirmation: "Stop the agent in Review #590? Its conversation is kept, and your next message starts it again." })
    .mockResolvedValueOnce({ killed: true, confirmation: null });
  render(resourceBar());
  openResources();
  expect(screen.queryByRole("button", { name: "Kill Claude Code" })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop Claude Code" })));
  const dialog = screen.getByRole("dialog", { name: "Stop agent?" });
  expect(within(dialog).getByText(/Its conversation is kept/)).toBeTruthy();
  // Asked about, and nothing more: the first call only asks.
  expect(rpc.mock.calls).toEqual([["tab:t1", false]]);
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Stop agent" })));
  expect(rpc.mock.calls).toEqual([["tab:t1", false], ["tab:t1", true]]);
  expect(screen.queryByRole("dialog", { name: "Stop agent?" })).toBeNull();
});

it("rejects confirmation clicks invalidated before React renders and ignores late confirmed replies", async () => {
  resourceFixture();
  const confirmed = delayedKill();
  const rpc = vi.spyOn(statusBar, "killResource")
    .mockResolvedValueOnce({ killed: false, confirmation: "Confirm current shell" })
    .mockReturnValueOnce(confirmed.promise);
  const view = render(resourceBar());
  openResources();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kill Shell" })));
  const dialog = screen.getByRole("dialog", { name: "Kill process?" });
  // The store invalidates synchronously before a subscriber render is flushed.
  statusState.resourcesAvailable = false;
  statusState.resourceGeneration++;
  fireEvent.click(within(dialog).getByRole("button", { name: "Kill process" }));
  expect(rpc).toHaveBeenCalledTimes(1);
  view.rerender(resourceBar());
  statusState.resourcesAvailable = true;
  view.rerender(resourceBar());
  openResources();
  // An idle row can still receive a confirmation from backend resampling.
  statusState.resourceSample!.processes[0].killRule = "idle";
  view.rerender(resourceBar());
  fireEvent.click(screen.getByRole("button", { name: "Kill Shell" }));
  statusState.resourceGeneration++;
  view.rerender(resourceBar());
  await act(async () => confirmed.resolve({ killed: false, confirmation: "Late resampled confirmation" }));
  expect(screen.queryByRole("dialog", { name: "Kill process?" })).toBeNull();
  expect(rpc.mock.calls).toEqual([["shell", false], ["shell", false]]);
});

describe("the runtime the app is moving to (#766)", () => {
  const waiting = (): import("@/lib/localRuntime").RuntimeSwitch => ({
    kind: "waiting", epoch: "owner",
    outdated: { running: "0.2.23", app: "0.2.24", work: ["Codex in “Web”, in the middle of a turn"], problem: null, failed: false, keeps: false, unkept: [] },
  });

  it("sits beside usage while a switch waits, and goes once it is done", () => {
    runtimeSwitch.current = waiting();
    const view = render(<StatusBar />);
    expect(screen.getByTestId("runtime-status").textContent).toBe("Runtime 0.2.23 · waiting for 1");
    expect(view.container.querySelector('[data-usage-agent="claude"]')).not.toBeNull();
    runtimeSwitch.current = null;
    view.rerender(<StatusBar />);
    expect(screen.queryByTestId("runtime-status")).toBeNull();
  });

  it("a hidden status bar still shows it, and only it, until the switch is done", () => {
    statusState.settings.visible = false;
    const view = render(<StatusBar />);
    expect(view.container.querySelector("[data-status-bar]")).toBeNull();
    runtimeSwitch.current = waiting();
    view.rerender(<StatusBar />);
    expect(screen.getByTestId("runtime-status").textContent).toBe("Runtime 0.2.23 · waiting for 1");
    expect(view.container.querySelector("[data-usage-agent]")).toBeNull();
    runtimeSwitch.current = { kind: "updating", from: "0.2.23", to: "0.2.24" };
    view.rerender(<StatusBar />);
    expect(screen.getByRole("status", { name: "Updating the runtime to 0.2.24" })).toBeTruthy();
    runtimeSwitch.current = null;
    view.rerender(<StatusBar />);
    expect(view.container.querySelector("[data-status-bar]")).toBeNull();
  });
});

it("bounds Resource and Usage popovers to available viewport height and keeps Reset Codex dialog outside the popover", async () => {
  resourceFixture();
  render(<TooltipProvider><StatusBar /></TooltipProvider>);
  openResources();
  const resourcePopover = screen.getByText("App resources").closest("[data-status-context-exempt]")!;
  expect(resourcePopover.className).toContain("--radix-popover-content-available-height");

  fireEvent.click(screen.getByRole("button", { name: /Claude/ }));
  const usagePopover = document.querySelector("[data-usage-popover]")!;
  expect(usagePopover.className).toContain("--radix-popover-content-available-height");

  fireEvent.click(within(usagePopover as HTMLElement).getByRole("button", { name: /^Codex/ }));
  const detail = document.querySelector('[data-usage-detail="codex"]') as HTMLElement;
  fireEvent.click(within(detail).getByRole("button", { name: "Reset now" }));
  const resetDialog = screen.getByRole("dialog", { name: "Reset Codex limits?" });
  expect(usagePopover.contains(resetDialog)).toBe(false);
});

it("uses calm chrome styling, elevated opaque popovers, and a success pill for keeping awake", () => {
  resourceFixture();
  keepAwakeState.holding = true;
  keepAwakeState.reasons = ["Active agent turn"];
  const { container } = render(<TooltipProvider><StatusBar /></TooltipProvider>);

  const bar = container.querySelector("[data-status-bar]") as HTMLElement;
  expect(bar.className).toContain("bg-transparent");
  expect(bar.className).toContain("text-xs");

  const awake = screen.getByTestId("status-keeping-awake");
  // A state is a word with a dot, not a filled badge.
  expect(awake.className).not.toContain("tx-status-pill");
  expect(awake.textContent).toContain("Keeping awake");

  openResources();
  const resourcePopover = screen.getByText("App resources").closest("[data-status-context-exempt]")!;
  expect(resourcePopover.className).toContain("bg-popover");
  expect(resourcePopover.className).toContain("shadow-elevated");
});

it("omits both the idle bottom status bar and SidebarUsageButton when no usage or runtime metrics are active", () => {
  statusState.usage = { windows: [] };
  statusState.settings.resources = true;
  statusState.resources = { agentCount: 0, orphanCount: 0, rssBytes: null, pressure: null };
  statusState.resourcesAvailable = false;
  keepAwakeState.holding = false;
  runtimeSwitch.current = null;

  const { container } = render(
    <TooltipProvider>
      <StatusBar />
      <SidebarUsageButton onOpenUsageDetails={openStats} />
    </TooltipProvider>,
  );
  expect(container.querySelector("[data-status-bar]")).toBeNull();
  expect(screen.queryByTestId("sidebar-footer-usage")).toBeNull();
});

it("renders a self-explanatory compact quota chip in SidebarUsageButton when live usage windows exist and opens the Usage popover", () => {
  const { rerender } = render(
    <TooltipProvider>
      <SidebarUsageButton onOpenUsageDetails={openStats} />
    </TooltipProvider>,
  );
  // Highest active window in beforeEach fixture is 82% -> error tone.
  const chip = screen.getByTestId("sidebar-footer-usage");
  expect(chip.textContent).toBe("82%");
  expect(chip.getAttribute("data-usage-tone")).toBe("error");
  expect(chip.className).toContain("shrink-0");
  expect(chip.className).toContain("focus-visible:ring-inset");
  expect(chip.className).toContain("@max-[220px]/sidebar-footer:px-1.5");
  fireEvent.click(chip);
  expect(document.querySelector("[data-usage-popover]")).not.toBeNull();

  // Normal usage (<= 59%) uses calm neutral tone.
  statusState.usage = {
    windows: [
      { agent: "claude", key: "five_hour", label: "5h", usedPercent: 34, resetsAt: Date.now() + 3_600_000, windowMinutes: 300, updatedAt: Date.now(), stale: false },
    ],
  };
  rerender(
    <TooltipProvider>
      <SidebarUsageButton onOpenUsageDetails={openStats} />
    </TooltipProvider>,
  );
  expect(screen.getByTestId("sidebar-footer-usage").textContent).toBe("34%");
  expect(screen.getByTestId("sidebar-footer-usage").getAttribute("data-usage-tone")).toBe("normal");
});

it("keeps the status bar usage chip while the sidebar is visible, whatever the sidebar mounts", () => {
  // The sidebar footer carries no usage control; the status bar is the one place usage lives and never steps aside for it.
  render(
    <TooltipProvider>
      <StatusBar />
      <SidebarUsageButton onOpenUsageDetails={openStats} />
    </TooltipProvider>,
  );
  expect(document.querySelector("[data-status-bar]")).not.toBeNull();
  expect(document.querySelector('[data-status-bar] [data-usage-agent="claude"]')).not.toBeNull();
});
