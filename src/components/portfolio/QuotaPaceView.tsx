import { useMemo, useState } from "react";
import { Gauge } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Blank, Notice, Row, Rows, Section, StateWord } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { formatResetsIn, type QuotaPaceRange, type QuotaPaceSnapshot, type QuotaSparkPoint, type QuotaWindowPace, type WorkstreamAttributionRow } from "./portfolioData";
import { lasts, providerOf, tightest } from "./quotaWords";

type SortKey = "share" | "lastHour" | "cost" | "label";
const SORTS: { value: SortKey; label: string; compare: (a: WorkstreamAttributionRow, b: WorkstreamAttributionRow) => number }[] = [
  { value: "share", label: "Most used first", compare: (a, b) => (b.xProviderBudget ?? 0) - (a.xProviderBudget ?? 0) || b.pctOfBurn - a.pctOfBurn },
  { value: "lastHour", label: "Fastest in the last hour", compare: (a, b) => b.lastHourPctPerHr - a.lastHourPctPerHr },
  { value: "cost", label: "Highest cost first", compare: (a, b) => (b.costUsdEstimate ?? 0) - (a.costUsdEstimate ?? 0) },
  { value: "label", label: "By name", compare: (a, b) => a.label.localeCompare(b.label) },
];

/** The pace over the range, against the dashed line at which the limit lasts exactly until it resets. */
function PaceLine({ points, tight }: { points: QuotaSparkPoint[]; tight: boolean }) {
  const width = 112;
  const height = 24;
  const known = points.map((point) => point.xBudget).filter((x): x is number => x != null && Number.isFinite(x));
  const max = Math.max(2, ...known);
  const y = (x: number) => Math.round(height - 3 - (Math.min(max, Math.max(0, x)) / max) * (height - 6));
  // Use beyond the reserve has no pace to divide by: it is drawn at the top, never as nothing.
  const values = points.map((point) => (point.xBudget != null && Number.isFinite(point.xBudget) ? point.xBudget : tight && point.burnPctPerHr > 0 ? max : 0));
  const drawn = values.length > 1 ? values : [values[0] ?? (tight ? max : 0), values[0] ?? (tight ? max : 0)];
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="hidden @min-[640px]/page:block">
      <line x1="0" y1={y(1)} x2={width} y2={y(1)} stroke="var(--hairline-strong)" strokeDasharray="3 3" />
      <polyline fill="none" stroke={tight ? "var(--destructive)" : "var(--muted-foreground)"} strokeWidth="1.5" strokeLinejoin="round" points={drawn.map((value, index) => `${Math.round((index / (drawn.length - 1)) * (width - 4)) + 2},${y(value)}`).join(" ")} />
    </svg>
  );
}

/** The last six hours of one user of a limit. */
function Hours({ bars }: { bars: number[] }) {
  const six = [...Array(Math.max(0, 6 - bars.length)).fill(0), ...bars.slice(-6)] as number[];
  const max = Math.max(0.01, ...six);
  return (
    <svg width="46" height="16" viewBox="0 0 46 16" aria-hidden="true" className="hidden @min-[640px]/page:block">
      {six.map((value, index) => {
        const tall = value > 0 ? Math.max(3, Math.round((value / max) * 15)) : 2;
        return <rect key={index} x={index * 8} y={16 - tall} width="6" height={tall} rx="1" fill={value > 0 ? "var(--muted-foreground)" : "var(--hairline-strong)"} />;
      })}
    </svg>
  );
}

/** One limit in a sentence: what is left, when it resets, and how fast it goes. */
function sentence(window: QuotaWindowPace): string {
  return [
    `${Math.round(window.leftPct)}% left`,
    window.hoursToReset != null && `resets in ${formatResetsIn(window.hoursToReset)}`,
    window.xBudget != null && window.xBudget > 0 && `${window.xBudget.toFixed(1)}× the pace that lasts`,
  ].filter(Boolean).join(" · ");
}

export function QuotaPaceView({ range, onRangeChange, snapshot, loading, error, onRefresh, onSelectWorkstream, onAskManagerToPace }: {
  range: QuotaPaceRange;
  onRangeChange: (range: QuotaPaceRange) => void;
  snapshot: QuotaPaceSnapshot | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onSelectWorkstream: (sectionId: string) => void;
  onAskManagerToPace: (prompt?: string) => void;
}) {
  const [sort, setSort] = useState<SortKey>("share");
  const users = useMemo(() => [...(snapshot?.attribution ?? [])].sort(SORTS.find((option) => option.value === sort)!.compare), [snapshot?.attribution, sort]);
  const windows = useMemo(() => [...(snapshot?.windows ?? [])].sort((a, b) => Number(lasts(b).tight) - Number(lasts(a).tight)), [snapshot?.windows]);

  if (error && !snapshot) return <div data-testid="portfolio-quota-pace"><Notice tone="failed" title="Couldn’t read the limits" action={<Button variant="secondary" size="sm" onClick={onRefresh}>Try again</Button>}>{error}</Notice></div>;
  if (loading && !snapshot) return <div data-testid="portfolio-quota-pace"><div data-testid="quota-pace-loading"><p role="status" className="sr-only">Reading the limits…</p><SkeletonRows rows={3} /></div></div>;
  if (!snapshot || windows.length === 0) {
    return (
      <div data-testid="portfolio-quota-pace">
        <Blank data-testid="quota-pace-empty" icon={Gauge} title="No limits read yet">Once your agents have worked for a while, this says whether each account’s limit lasts until it resets, and what uses it.</Blank>
      </div>
    );
  }

  const worst = tightest(windows);
  const spare = windows.find((window) => !lasts(window).tight && (window.status === "headroom" || (window.xBudget != null && window.xBudget <= 0.85 && window.leftPct > 20)));
  const top = worst && users.find((row) => providerOf(row) === providerOf(worst));
  return (
    <div className="flex flex-col gap-8" data-testid="portfolio-quota-pace">
      {worst && (
        <div data-testid="quota-advisor-callout">
          <Notice
            tone="attention"
            title={worst.status === "exhausted" ? `${providerOf(worst)} is used up` : worst.status === "over" && !worst.emptyBeforeReset ? `${providerOf(worst)} is into its reserve` : `${providerOf(worst)} runs out before it resets`}
            action={<Button variant="secondary" size="sm" onClick={() => onAskManagerToPace(`Rebalance active workstreams so ${providerOf(worst)} stays near 1.0× weekly budget before reset.`)}>Ask the manager to slow it down</Button>}
          >
            {[top && `${top.label} uses the most of it.`, spare && `${providerOf(spare)} has room to spare.`].filter(Boolean).join(" ")}
          </Notice>
        </div>
      )}

      <Section
        title="Do they last?"
        note={`At 1× a limit is used up just as it resets, with ${Math.round(snapshot.reservePct)}% kept back. All of this is estimated.`}
        actions={<Segmented<QuotaPaceRange> aria-label="Pace over" value={range} onChange={onRangeChange} options={[{ value: "6h", label: "6 hours" }, { value: "24h", label: "24 hours" }, { value: "7d", label: "7 days" }]} />}
      >
        <Rows label="Limits">
          {windows.map((window) => {
            const state = lasts(window);
            return (
              <Row
                key={`${window.agent}:${window.accountId}:${window.windowKey}`}
                data-testid={`quota-window-${window.agent}-${window.windowKey}`}
                title={<>{providerOf(window)} <span className="font-normal text-muted-foreground">{[window.accountLabel || window.accountId, window.windowLabel || window.windowKey].filter(Boolean).join(", ")}</span></>}
                note={<span title={`${window.burnPctPerHr.toFixed(2)}% an hour${window.budgetPctPerHr != null ? `; ${window.budgetPctPerHr.toFixed(2)}% an hour would last` : ""}`}>{sentence(window)}</span>}
                state={<StateWord tone={state.tone}>{state.label}</StateWord>}
                meta={<PaceLine points={window.sparkline} tight={state.tight} />}
              />
            );
          })}
        </Rows>
      </Section>

      <Section
        title="What uses them"
        actions={users.length > 1 && <OnyxSelect aria-label="Order" variant="compact" value={sort} onValueChange={(next) => setSort(next as SortKey)} options={SORTS.map(({ value, label }) => ({ value, label }))} />}
      >
        {users.length === 0 ? <p className="text-body text-muted-foreground">Nothing used a limit in this time.</p> : (
          <Rows label="What uses the limits">
            {users.map((row) => (
              <Row
                key={row.id}
                data-testid={`quota-attr-row-${row.id}`}
                title={row.label}
                onOpen={row.sectionId ? () => onSelectWorkstream(row.sectionId!) : undefined}
                note={[`${Math.round(row.pctOfBurn)}% of the use of ${providerOf(row)}`, row.modelEffort, row.costUsdEstimate != null && `about $${row.costUsdEstimate.toFixed(2)}`].filter(Boolean).join(" · ")}
                state={row.xProviderBudget != null && row.xProviderBudget > 1 ? <StateWord tone="attention">{row.xProviderBudget.toFixed(1)}× alone</StateWord> : undefined}
                meta={<span className="flex items-center gap-3" title={`${row.lastHourPctPerHr.toFixed(2)}% in the last hour`}><Hours bars={row.hourlyBars} /></span>}
              />
            ))}
          </Rows>
        )}
      </Section>
    </div>
  );
}
