import { useMemo, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AlertCircle, ArrowDown, ArrowUp, Gauge, RefreshCw, Sparkles } from "@/icons";
import { cn } from "@/lib/cn";
import {
  formatRelativeTime,
  formatResetsIn,
  type QuotaPaceRange,
  type QuotaPaceSnapshot,
  type QuotaSparkPoint,
  type QuotaWindowPace,
  type WorkstreamAttributionRow,
} from "./portfolioData";

export interface QuotaPaceViewProps {
  range: QuotaPaceRange;
  onRangeChange: (range: QuotaPaceRange) => void;
  snapshot: QuotaPaceSnapshot | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onSelectWorkstream: (sectionId: string) => void;
  onAskManagerToPace: (prompt?: string) => void;
}

type SortKey = "label" | "provider" | "lastHour" | "avg" | "xBudget" | "share" | "cost";

const RANGE_OPTIONS: { value: QuotaPaceRange; label: string }[] = [
  { value: "6h", label: "last 6 h" },
  { value: "24h", label: "24 h" },
  { value: "7d", label: "7 d" },
];

function BurnSparkline({ points, overBudget }: { points: QuotaSparkPoint[]; overBudget: boolean }) {
  const width = 320;
  const height = 30;
  const numericX = points.map((p) => p.xBudget).filter((x): x is number => x != null && Number.isFinite(x));
  const maxX = Math.max(2.0, ...numericX, 1.2);
  const yForX = (x: number) => {
    const clamped = Math.max(0, Math.min(maxX, x));
    return Math.round((height - 4) - (clamped / maxX) * (height - 8));
  };
  const targetY = yForX(1.0);
  const stroke = overBudget ? "var(--destructive)" : "var(--accent-add)";

  const plotted = points.map((p) => {
    if (p.xBudget != null && Number.isFinite(p.xBudget)) return p.xBudget;
    return overBudget && p.burnPctPerHr > 0 ? maxX : 0;
  });

  const coords =
    plotted.length > 0
      ? plotted.map((val, idx) => {
          const x = plotted.length === 1 ? width - 4 : Math.round((idx / (plotted.length - 1)) * (width - 8) + 4);
          return { x, y: yForX(val) };
        })
      : [
          { x: 4, y: overBudget ? yForX(maxX) : height - 4 },
          { x: width - 4, y: overBudget ? yForX(maxX) : height - 4 },
        ];
  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(" ");
  const last = coords[coords.length - 1];

  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <line
        x1="0"
        y1={targetY}
        x2={width}
        y2={targetY}
        stroke="var(--hairline-strong)"
        strokeDasharray="3 3"
        strokeWidth="1"
      />
      <polyline fill="none" stroke={stroke} strokeWidth="1.8" points={polylinePoints} />
      <circle cx={last.x} cy={last.y} r="2.8" fill={stroke} />
    </svg>
  );
}

function HourlySparkbars({ bars }: { bars: number[] }) {
  const normalized = bars.length >= 6 ? bars.slice(-6) : [...Array(6 - bars.length).fill(0), ...bars];
  const max = Math.max(0.01, ...normalized);
  return (
    <svg width="64" height="16" viewBox="0 0 64 16" aria-hidden="true">
      {normalized.map((value, idx) => {
        const h = value > 0 ? Math.max(3, Math.round((value / max) * 15)) : 2;
        const y = 16 - h;
        const fill = value > 0 ? "var(--primary)" : "var(--surface-muted)";
        return <rect key={idx} x={idx * 11} y={y} width={idx === 5 ? 9 : 8} height={h} rx={1} fill={fill} />;
      })}
    </svg>
  );
}

function ratioToneClass(window: QuotaWindowPace): string {
  if (window.status === "exhausted" || window.status === "over" || (window.xBudget != null && window.xBudget > 1.25)) {
    return "text-destructive";
  }
  if (window.xBudget != null && window.xBudget > 1.0) return "text-warning";
  if (window.xBudget === 0) return "text-info";
  return "text-add";
}

export function QuotaPaceView({
  range,
  onRangeChange,
  snapshot,
  loading,
  error,
  onRefresh,
  onSelectWorkstream,
  onAskManagerToPace,
}: QuotaPaceViewProps) {
  const [sortKey, setSortKey] = useState<SortKey>("xBudget");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const sortedAttribution = useMemo(() => {
    const rows = [...(snapshot?.attribution ?? [])];
    const mult = sortDir === "desc" ? -1 : 1;
    rows.sort((a: WorkstreamAttributionRow, b: WorkstreamAttributionRow) => {
      switch (sortKey) {
        case "label":
          return mult * a.label.localeCompare(b.label);
        case "provider":
          return mult * (a.providerLabel || a.agent).localeCompare(b.providerLabel || b.agent);
        case "lastHour":
          return mult * (a.lastHourPctPerHr - b.lastHourPctPerHr);
        case "avg":
          return mult * (a.avgPctPerHr - b.avgPctPerHr);
        case "share":
          return mult * (a.pctOfBurn - b.pctOfBurn);
        case "cost":
          return mult * ((a.costUsdEstimate ?? 0) - (b.costUsdEstimate ?? 0));
        case "xBudget":
        default:
          return mult * ((a.xProviderBudget ?? 0) - (b.xProviderBudget ?? 0));
      }
    });
    return rows;
  }, [snapshot?.attribution, sortKey, sortDir]);

  const advisor = useMemo(() => {
    if (!snapshot) return null;
    const hotWindow = snapshot.windows.find((w) => w.status === "over" || w.status === "exhausted" || (w.xBudget ?? 0) > 1.0);
    const headroomWindow = snapshot.windows.find((w) => w.status === "headroom" || (w.xBudget != null && w.xBudget <= 0.85 && w.leftPct > 20));
    const topConsumer = sortedAttribution[0];
    if (!hotWindow && !topConsumer) return null;
    return { hotWindow, headroomWindow, topConsumer };
  }, [snapshot, sortedAttribution]);

  const sortIndicator = (key: SortKey) =>
    sortKey === key ? (
      sortDir === "desc" ? (
        <ArrowDown className="inline size-3" />
      ) : (
        <ArrowUp className="inline size-3" />
      )
    ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="portfolio-quota-pace">
      {/* Header */}
      <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-hairline px-6">
        <h1 className="m-0 text-base font-semibold tracking-tight text-foreground">Pace report</h1>

        <div
          role="group"
          aria-label="Quota pace range"
          className="flex items-center rounded-full border border-border bg-veil-raised p-0.5 text-2xs"
        >
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={range === opt.value}
              onClick={() => onRangeChange(opt.value)}
              className={cn(
                "rounded-full px-2.5 py-0.5 transition-colors",
                range === opt.value
                  ? "bg-selected font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <span className="rounded-full border border-border bg-veil-raised px-2.5 py-0.5 text-2xs text-muted-foreground">
          estimates
        </span>
        <span className="rounded-full border border-border bg-veil-raised px-2.5 py-0.5 font-mono text-2xs text-muted-foreground">
          Reserve {Math.round(snapshot?.reservePct ?? 5)}%
        </span>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-2xs text-faint">
            {snapshot?.generatedAt ? `Updated ${formatRelativeTime(snapshot.generatedAt)}` : loading ? "Loading…" : "Waiting for samples"}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh pace report"
            className="rounded-md p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw className="size-3.5" />}
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-4">
        {error && !snapshot ? (
          <div
            role="alert"
            className="flex flex-col items-center justify-center rounded-xl border border-pill-error-border bg-pill-error-bg px-6 py-10 text-center"
          >
            <AlertCircle className="mb-2 size-5 text-pill-error-fg" />
            <p className="m-0 text-sm font-medium text-foreground">Quota pace telemetry unavailable</p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">{error}</p>
            <button
              type="button"
              onClick={onRefresh}
              className="mt-3 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-surface-hover"
            >
              Retry
            </button>
          </div>
        ) : loading && !snapshot ? (
          <div
            data-testid="quota-pace-loading"
            className="flex flex-col gap-3 rounded-xl border border-border bg-card p-6 text-xs text-muted-foreground"
          >
            Loading quota pace windows…
          </div>
        ) : !snapshot || snapshot.windows.length === 0 ? (
          <div
            data-testid="quota-pace-empty"
            className="flex flex-col items-center justify-center rounded-xl border border-border bg-card px-8 py-12 text-center"
          >
            <Gauge className="mb-2 size-6 text-muted-foreground" />
            <h2 className="m-0 text-sm font-semibold text-foreground">No provider quota windows recorded yet</h2>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              As provider usage polls run in the background, rolling burn rates and reset-aware budget targets will
              appear here automatically.
            </p>
          </div>
        ) : (
          <>
            {/* Section 1: Are we on budget? */}
            <section aria-labelledby="quota-budget-heading">
              <h2
                id="quota-budget-heading"
                className="m-0 mb-2.5 text-3xs font-semibold uppercase tracking-wider text-faint"
              >
                1. Are we on budget?
              </h2>

              <div className="grid grid-cols-[155px_54px_76px_68px_124px_minmax(140px,1fr)_122px] items-center gap-3 border-b border-hairline pb-2 text-2xs font-medium text-faint">
                <div>Provider</div>
                <div className="text-right">Left</div>
                <div className="text-right">Resets in</div>
                <div className="text-right">× budget</div>
                <div className="text-right">Burn / budget %/h</div>
                <div className="flex items-center gap-2 pl-2">
                  <span className="rounded bg-veil-strong px-1.5 py-0.5 text-3xs text-foreground">Burn</span>
                  <span>
                    {range === "6h" ? "last 6 h" : range === "24h" ? "last 24 h" : "last 7 d"} (dashed = 1.0× budget)
                  </span>
                </div>
                <div className="text-right">Empty in / reset</div>
              </div>

              <div className="divide-y divide-hairline">
                {snapshot.windows.map((win) => {
                  const isOver = win.status === "over" || win.status === "exhausted" || (win.xBudget ?? 0) > 1.0;
                  return (
                    <div
                      key={`${win.agent}:${win.accountId}:${win.windowKey}`}
                      data-testid={`quota-window-${win.agent}-${win.windowKey}`}
                      className="grid grid-cols-[155px_54px_76px_68px_124px_minmax(140px,1fr)_122px] items-center gap-3 py-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">
                          {win.providerLabel || win.agent}
                        </div>
                        <div className="truncate text-2xs text-faint">
                          {win.accountLabel || win.accountId}
                          {win.windowLabel ? ` (${win.windowLabel})` : win.windowKey ? ` (${win.windowKey})` : ""}
                        </div>
                      </div>
                      <div
                        className={cn(
                          "text-right font-mono text-xs font-medium",
                          win.leftPct <= 5
                            ? "text-destructive"
                            : win.leftPct <= 15
                              ? "text-warning"
                              : "text-foreground",
                        )}
                      >
                        {Math.round(win.leftPct)}%
                      </div>
                      <div className="text-right font-mono text-xs text-secondary-foreground">
                        {formatResetsIn(win.hoursToReset)}
                      </div>
                      <div className={cn("text-right font-mono text-sm font-semibold", ratioToneClass(win))}>
                        {win.xBudget != null ? `${win.xBudget.toFixed(1)}×` : "–"}
                      </div>
                      <div className="text-right font-mono text-xs">
                        <span className="text-foreground">{win.burnPctPerHr.toFixed(2)}</span>{" "}
                        <span className="text-faint">
                          / {win.budgetPctPerHr != null ? win.budgetPctPerHr.toFixed(2) : "—"}
                        </span>
                      </div>
                      <div className="px-2">
                        <BurnSparkline points={win.sparkline} overBudget={isOver} />
                      </div>
                      <div className="text-right">
                        {win.status === "exhausted" ? (
                          <span className="inline-block rounded-full border border-pill-error-border bg-pill-error-bg px-2.5 py-0.5 font-mono text-2xs text-pill-error-fg">
                            exhausted
                          </span>
                        ) : win.emptyBeforeReset && win.emptyInHours != null && win.hoursToReset != null ? (
                          <span className="inline-block rounded-full border border-pill-error-border bg-pill-error-bg px-2.5 py-0.5 font-mono text-2xs text-pill-error-fg">
                            {Math.round(win.emptyInHours)}h / {Math.round(win.hoursToReset)}h
                          </span>
                        ) : win.status === "over" ? (
                          <span className="inline-block rounded-full border border-pill-error-border bg-pill-error-bg px-2.5 py-0.5 font-mono text-2xs text-pill-error-fg">
                            over reserve
                          </span>
                        ) : win.status === "headroom" ? (
                          <span className="text-2xs text-add">headroom</span>
                        ) : win.status === "unknown" ? (
                          <span className="text-2xs text-faint">idle</span>
                        ) : (
                          <span className="text-2xs text-faint">on pace</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <p className="m-0 mt-2.5 text-2xs text-faint">
                <strong className="text-secondary-foreground">Budget</strong> = the burn that leaves just the reserve at
                reset (<span className="font-mono">(left − reserve) ÷ hours to reset</span>).{" "}
                <strong className="text-secondary-foreground">1.0×</strong> = on budget,{" "}
                <strong className="text-secondary-foreground">2×</strong> = twice too fast,{" "}
                <strong className="text-secondary-foreground">0.5×</strong> = half of capacity. Dashed line = 1.0×;
                badge reads <strong className="text-secondary-foreground">hours until empty / hours before reset</strong>
                .
              </p>
            </section>

            {/* Portfolio Manager Pacing Callout */}
            {advisor?.hotWindow && (
              <div
                data-testid="quota-advisor-callout"
                className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-primary/10 px-4 py-2.5"
              >
                <Sparkles className="size-4 shrink-0 text-info" aria-hidden />
                <div className="min-w-0 flex-1 text-xs text-secondary-foreground">
                  <strong className="text-foreground">Portfolio Manager note:</strong>{" "}
                  {advisor.topConsumer && advisor.topConsumer.xProviderBudget != null ? (
                    <>
                      {advisor.topConsumer.label} is drawing{" "}
                      <span className="font-mono text-destructive">
                        {advisor.topConsumer.xProviderBudget.toFixed(2)}×
                      </span>{" "}
                      of {advisor.topConsumer.providerLabel || advisor.topConsumer.agent} budget.
                    </>
                  ) : advisor.hotWindow.status === "exhausted" ? (
                    <>
                      {advisor.hotWindow.providerLabel || advisor.hotWindow.agent} is{" "}
                      <span className="font-mono text-destructive">exhausted</span> (0% left until reset).
                    </>
                  ) : advisor.hotWindow.xBudget != null ? (
                    <>
                      {advisor.hotWindow.providerLabel || advisor.hotWindow.agent} is burning at{" "}
                      <span className="font-mono text-destructive">
                        {advisor.hotWindow.xBudget.toFixed(1)}×
                      </span>{" "}
                      budget.
                    </>
                  ) : (
                    <>
                      {advisor.hotWindow.providerLabel || advisor.hotWindow.agent} is{" "}
                      <span className="font-mono text-destructive">over its reserve budget</span>.
                    </>
                  )}
                  {advisor.headroomWindow && (
                    <>
                      {" "}
                      Shifting workers to{" "}
                      <span className="font-mono text-foreground">
                        {advisor.headroomWindow.providerLabel || advisor.headroomWindow.agent}
                      </span>{" "}
                      headroom helps return pace near <span className="font-mono text-add">1.0×</span>.
                    </>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onAskManagerToPace(
                      `Rebalance active workstreams so ${advisor.hotWindow?.providerLabel || advisor.hotWindow?.agent} stays near 1.0× weekly budget before reset.`,
                    )
                  }
                  className="ml-auto shrink-0 rounded-lg bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-95"
                >
                  Ask manager to pace
                </button>
              </div>
            )}

            {/* Section 2: What is using it? */}
            <section aria-labelledby="quota-attribution-heading" className="flex flex-col">
              <h2
                id="quota-attribution-heading"
                className="m-0 mb-2 text-3xs font-semibold uppercase tracking-wider text-faint"
              >
                2. What is using it? Share of each provider&apos;s weekly quota, per hour
              </h2>

              {sortedAttribution.length === 0 ? (
                <div className="rounded-xl border border-hairline bg-card px-4 py-6 text-center text-xs text-muted-foreground">
                  No per-workstream burn attributed in this lookback window yet.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-[minmax(0,1.7fr)_130px_118px_72px_78px_78px_98px_74px] items-center gap-2 border-b border-hairline pb-2 text-2xs font-medium text-faint">
                    <button type="button" onClick={() => toggleSort("label")} className="text-left hover:text-foreground">
                      Work {sortIndicator("label")}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort("provider")}
                      className="text-left hover:text-foreground"
                    >
                      Provider {sortIndicator("provider")}
                    </button>
                    <div>Model · effort</div>
                    <button
                      type="button"
                      onClick={() => toggleSort("share")}
                      className="text-right hover:text-foreground"
                    >
                      Share {sortIndicator("share")}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort("lastHour")}
                      className="text-right hover:text-foreground"
                    >
                      Last hr %/h {sortIndicator("lastHour")}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort("cost")}
                      className="text-right hover:text-foreground"
                    >
                      Est. cost {sortIndicator("cost")}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort("xBudget")}
                      className="text-right hover:text-foreground"
                    >
                      × budget {sortIndicator("xBudget")}
                    </button>
                    <div className="text-right">Per hour</div>
                  </div>

                  <div className="divide-y divide-hairline">
                    {sortedAttribution.map((row) => (
                      <div
                        key={row.id}
                        data-testid={`quota-attr-row-${row.id}`}
                        className="grid grid-cols-[minmax(0,1.7fr)_130px_118px_72px_78px_78px_98px_74px] items-center gap-2 py-2.5 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "grid size-4 shrink-0 place-items-center rounded-full text-3xs font-semibold",
                              row.priority != null
                                ? "bg-add/15 text-add"
                                : "bg-veil-raised text-faint",
                            )}
                          >
                            {row.priority != null ? row.priority : "–"}
                          </span>
                          {row.sectionId ? (
                            <button
                              type="button"
                              onClick={() => onSelectWorkstream(row.sectionId!)}
                              className="truncate text-left font-medium text-foreground hover:underline"
                            >
                              {row.label}
                            </button>
                          ) : (
                            <span className="truncate text-secondary-foreground">{row.label}</span>
                          )}
                        </div>
                        <div className="truncate text-secondary-foreground">{row.providerLabel || row.agent}</div>
                        <div className="truncate font-mono text-2xs text-muted-foreground">
                          {row.modelEffort || "—"}
                        </div>
                        <div className="text-right font-mono text-secondary-foreground">
                          {Math.round(row.pctOfBurn)}%
                        </div>
                        <div className="text-right font-mono font-medium text-foreground">
                          {row.lastHourPctPerHr.toFixed(2)}
                        </div>
                        <div className="text-right font-mono text-muted-foreground">
                          {row.costUsdEstimate != null ? `$${row.costUsdEstimate.toFixed(2)}` : "–"}
                        </div>
                        <div
                          className={cn(
                            "text-right font-mono font-semibold",
                            row.xProviderBudget != null && row.xProviderBudget > 1.0
                              ? "text-destructive"
                              : "text-secondary-foreground",
                          )}
                        >
                          {row.xProviderBudget != null ? `${row.xProviderBudget.toFixed(2)}×` : "–"}
                        </div>
                        <div className="flex justify-end">
                          <HourlySparkbars bars={row.hourlyBars} />
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
