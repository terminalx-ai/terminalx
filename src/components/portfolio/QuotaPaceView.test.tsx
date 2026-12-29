import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuotaPaceView } from "./QuotaPaceView";
import type { QuotaPaceSnapshot } from "./portfolioData";

const SAMPLE_SNAPSHOT: QuotaPaceSnapshot = {
  generatedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  range: "6h",
  reservePct: 5,
  overBudgetCount: 1,
  windows: [
    {
      agent: "claude",
      providerLabel: "Claude Code",
      accountId: "personal",
      accountLabel: "Personal",
      windowKey: "7d",
      windowLabel: "7d",
      usedPercent: 11,
      leftPct: 89,
      hoursToReset: 117,
      budgetPctPerHr: 0.56,
      burnPctPerHr: 2.27,
      xBudget: 4.1,
      emptyInHours: 39,
      emptyBeforeReset: true,
      status: "over",
      sparkline: [
        { ts: "2026-12-22T12:00:00Z", xBudget: 0.8, burnPctPerHr: 0.45 },
        { ts: "2026-12-22T15:00:00Z", xBudget: 1.9, burnPctPerHr: 1.06 },
        { ts: "2026-12-22T18:00:00Z", xBudget: 4.1, burnPctPerHr: 2.27 },
      ],
    },
    {
      agent: "agy-claude",
      providerLabel: "Claude / GPT (agy)",
      accountId: "pool",
      accountLabel: "Antigravity pool",
      windowKey: "7d",
      usedPercent: 45,
      leftPct: 55,
      hoursToReset: 157,
      budgetPctPerHr: 0.34,
      burnPctPerHr: 0.27,
      xBudget: 0.8,
      emptyInHours: 204,
      emptyBeforeReset: false,
      status: "headroom",
      sparkline: [
        { ts: "2026-12-22T12:00:00Z", xBudget: 0.4, burnPctPerHr: 0.14 },
        { ts: "2026-12-22T18:00:00Z", xBudget: 0.8, burnPctPerHr: 0.27 },
      ],
    },
  ],
  attribution: [
    {
      id: "attr-1",
      sectionId: "ws-translation",
      label: "Translation waves",
      priority: 2,
      agent: "claude",
      providerLabel: "Claude Code",
      modelEffort: "Sonnet · M",
      lastHourPctPerHr: 4.58,
      avgPctPerHr: 0.76,
      xProviderBudget: 13.53,
      pctOfBurn: 74,
      costUsdEstimate: 19.2,
      hourlyBars: [0, 0, 0, 0, 0.2, 4.58],
    },
    {
      id: "attr-2",
      sectionId: null,
      label: "Other threads in terminalx-app",
      priority: null,
      agent: "claude",
      providerLabel: "Claude Code",
      modelEffort: "—",
      lastHourPctPerHr: 0.83,
      avgPctPerHr: 0.16,
      xProviderBudget: 1.5,
      pctOfBurn: 26,
      costUsdEstimate: 4.1,
      hourlyBars: [0, 0, 0, 0, 0.3, 0.83],
    },
  ],
};

afterEach(() => {
  cleanup();
});

const pick = (label: string, option: string) => {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
};

describe("QuotaPaceView", () => {
  it("says which limit does not last, draws its pace against the one that lasts, and offers to slow it down", () => {
    const onRangeChange = vi.fn();
    const onAskManagerToPace = vi.fn();
    const { container } = render(
      <QuotaPaceView
        range="6h"
        onRangeChange={onRangeChange}
        snapshot={SAMPLE_SNAPSHOT}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        onSelectWorkstream={vi.fn()}
        onAskManagerToPace={onAskManagerToPace}
      />,
    );

    expect(screen.getByText(/with 5% kept back/)).toBeTruthy();
    expect(screen.getByTestId("quota-window-claude-7d").textContent).toContain("4.1×");
    expect(screen.getByTestId("quota-window-claude-7d").textContent).toMatch(/Empty in/);
    expect(screen.getByTestId("quota-window-agy-claude-7d").textContent).toContain("Room to spare");
    // Dashed 1.0x reference line in sparkline SVGs
    expect(container.querySelectorAll('line[stroke-dasharray="3 3"]').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("radio", { name: "24 hours" }));
    expect(onRangeChange).toHaveBeenCalledWith("24h");
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    expect(onRangeChange).toHaveBeenCalledWith("7d");

    expect(screen.getByTestId("quota-advisor-callout")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ask the manager to slow it down" }));
    expect(onAskManagerToPace).toHaveBeenCalledOnce();
  });

  it("orders what uses the limits and opens the workstream behind a row", () => {
    const onSelectWorkstream = vi.fn();
    render(
      <QuotaPaceView
        range="6h"
        onRangeChange={vi.fn()}
        snapshot={SAMPLE_SNAPSHOT}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        onSelectWorkstream={onSelectWorkstream}
        onAskManagerToPace={vi.fn()}
      />,
    );

    const getOrder = () =>
      screen.getAllByTestId(/^quota-attr-row-/).map((el) => el.getAttribute("data-testid"));
    expect(getOrder()).toEqual(["quota-attr-row-attr-1", "quota-attr-row-attr-2"]);

    pick("Order", "Highest cost first");
    expect(getOrder()).toEqual(["quota-attr-row-attr-1", "quota-attr-row-attr-2"]);
    pick("Order", "By name");
    expect(getOrder()).toEqual(["quota-attr-row-attr-2", "quota-attr-row-attr-1"]);

    // The last six hours are drawn on each row
    const firstRow = screen.getByTestId("quota-attr-row-attr-1");
    expect(firstRow.querySelectorAll("svg rect")).toHaveLength(6);

    fireEvent.click(within(firstRow).getByRole("button", { name: "Translation waves" }));
    expect(onSelectWorkstream).toHaveBeenCalledWith("ws-translation");
  });

  it("renders clean loading, empty, and error/unavailable states with retry", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <QuotaPaceView
        range="6h"
        onRangeChange={vi.fn()}
        snapshot={null}
        loading={true}
        error={null}
        onRefresh={onRefresh}
        onSelectWorkstream={vi.fn()}
        onAskManagerToPace={vi.fn()}
      />,
    );
    expect(screen.getByTestId("quota-pace-loading")).toBeTruthy();

    rerender(
      <QuotaPaceView
        range="6h"
        onRangeChange={vi.fn()}
        snapshot={{ generatedAt: new Date().toISOString(), range: "6h", reservePct: 5, overBudgetCount: 0, windows: [], attribution: [] }}
        loading={false}
        error={null}
        onRefresh={onRefresh}
        onSelectWorkstream={vi.fn()}
        onAskManagerToPace={vi.fn()}
      />,
    );
    expect(screen.getByTestId("quota-pace-empty")).toBeTruthy();

    rerender(
      <QuotaPaceView
        range="6h"
        onRangeChange={vi.fn()}
        snapshot={null}
        loading={false}
        error="Backend usage tracker offline"
        onRefresh={onRefresh}
        onSelectWorkstream={vi.fn()}
        onAskManagerToPace={vi.fn()}
      />,
    );
    expect(screen.getByText("Backend usage tracker offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("says that a used-up account and one into its reserve are just that, and never that they last", () => {
    const snap: QuotaPaceSnapshot = {
      generatedAt: new Date().toISOString(),
      range: "6h",
      reservePct: 5,
      overBudgetCount: 2,
      windows: [
        {
          agent: "claude",
          providerLabel: "Claude Code",
          accountId: "local",
          accountLabel: "Personal",
          windowKey: "7d",
          windowLabel: "7d",
          usedPercent: 100,
          leftPct: 0,
          hoursToReset: 48,
          budgetPctPerHr: 0,
          burnPctPerHr: 1.5,
          xBudget: null,
          emptyInHours: 0,
          emptyBeforeReset: true,
          status: "exhausted",
          sparkline: [{ ts: new Date().toISOString(), xBudget: null, burnPctPerHr: 1.5 }],
        },
        {
          agent: "codex",
          providerLabel: "Codex",
          accountId: "work",
          accountLabel: "Work",
          windowKey: "7d",
          windowLabel: "7d",
          usedPercent: 97,
          leftPct: 3,
          hoursToReset: 24,
          budgetPctPerHr: 0,
          burnPctPerHr: 0.4,
          xBudget: null,
          emptyInHours: null,
          emptyBeforeReset: false,
          status: "over",
          sparkline: [{ ts: new Date().toISOString(), xBudget: null, burnPctPerHr: 0.4 }],
        },
      ],
      attribution: [],
    };
    render(
      <QuotaPaceView
        range="6h"
        onRangeChange={vi.fn()}
        snapshot={snap}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        onSelectWorkstream={vi.fn()}
        onAskManagerToPace={vi.fn()}
      />,
    );
    expect(screen.getByTestId("quota-window-claude-7d").textContent).toContain("Used up");
    expect(screen.getByTestId("quota-window-codex-7d").textContent).toContain("Into the reserve");
    expect(screen.getByTestId("quota-window-codex-7d").textContent).not.toContain("Lasts");
    const callout = screen.getByTestId("quota-advisor-callout");
    expect(callout.textContent).toContain("Claude Code is used up");
    expect(callout.textContent).not.toContain("0.0×");
  });
});
