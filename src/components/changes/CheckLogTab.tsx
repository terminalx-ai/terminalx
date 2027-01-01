import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { CircleCheck, CircleX, Copy, ExternalLink, Search } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import type { CheckLog } from "@/lib/api";
import { checkBucket, checkDurationMs, checkStateLabel, durationLabel, isFailingCheck } from "@/lib/checks";
import { showRerunFailed } from "@/lib/checkToasts";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import type { CheckLogEditorEntry } from "@/lib/editors";
import { fixChecksLabel } from "@/lib/branchStepView";
import { showError } from "@/lib/errorToasts";
import { requestFixErrors } from "@/lib/fixCheckErrors";
import { localGitSource } from "@/lib/gitSource";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { bindingText, joinKeycaps } from "@/lib/shortcuts";
import { usePrefs } from "@/lib/prefs";
import { useTheme } from "@/lib/theme";
import { ansiSpans, plainLog } from "./AnsiLog";
import { webUrl } from "./PrChecks";

/** Fixed baseline line height (px) matching `leading-[1.4]` on `<pre>` for row virtualization. */
export const CHECK_LOG_ROW_HEIGHT = 19;

/** Virtual row height scaled with Appearance › Font size (`--type-scale`) so Large text is not clipped. */
export function checkLogRowHeight(fontScale?: string | null): number {
  const scale = fontScale === "lg" ? 1.1428571 : fontScale === "sm" ? 0.8571429 : 1;
  const fontPx = Math.max(12, 13 * scale);
  return Math.max(CHECK_LOG_ROW_HEIGHT, Math.ceil(fontPx * 1.4));
}
/** Logs above this line count render only the visible viewport slice plus overscan. */
export const CHECK_LOG_VIRTUALIZE_THRESHOLD = 120;
const CHECK_LOG_OVERSCAN = 20;
const CHECK_LOG_PADDING_TOP = 12;
const CHECK_LOG_TRUNCATED_BANNER_HEIGHT = 28;
const FALLBACK_VIEWPORT_HEIGHT = 600;
const EMPTY_MATCHES: number[] = [];
const EMPTY_MATCH_SET = new Set<number>();

const ESC_NOTATION = /\^\[(?=\[[\d;]*m)/g;
const ANSI_CONTROLS = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[@-_]/g;
const CTRL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const HAS_ESCAPE_OR_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\^\[/;

/** Strips ANSI and control escapes to lowercase plain text matching `plainLog`, without allocating style spans. */
export function plainLineLower(text: string): string {
  if (!HAS_ESCAPE_OR_CTRL.test(text)) return text.toLowerCase();
  return text
    .replace(ESC_NOTATION, "\x1b")
    .replace(ANSI_CONTROLS, "")
    .replace(CTRL_CHARS, "")
    .toLowerCase();
}

/** One line of `gh run view --log`: the step it belongs to and its text, without the job and timestamp columns. */
export interface LogLine { step: string | null; text: string }

/**
 * `gh run view --log` prefixes every line with its job and step, tab
 * separated, then GitHub's timestamp. The viewer shows the text; the step is
 * kept to say which step failed. Lines without the columns are kept whole.
 */
export function parseRunLog(text: string): LogLine[] {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((line) => {
    const columns = line.split("\t");
    if (columns.length < 3) return { step: null, text: line };
    const rest = columns.slice(2).join("\t");
    return { step: columns[1] || null, text: rest.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, "") };
  });
}

/** The steps a log covers, in the order they ran. */
export function logSteps(lines: LogLine[]): string[] {
  const steps: string[] = [];
  for (const line of lines) if (line.step && !steps.includes(line.step)) steps.push(line.step);
  return steps;
}

/** The hand-off bar's sentence: what Fix errors sends and how much. */
export function handOffText(failures: number): string {
  const what = failures === 1 ? "the failure" : failures === 2 ? "both failures" : `all ${failures} failures`;
  return `Send ${what} to the agent. The logs go in as one attachment, trimmed to 256 KB.`;
}

/**
 * A check's log in a centre tab (PRO-394, design 05.09): the check, its run
 * and job, Copy log, Re-run job and the run on GitHub; Failed steps or the
 * Full log with Find in log; the log; and a bar that hands the failures to
 * the agent with Fix errors. The Checks tab marks the check while it is shown.
 */
/** Cloud check-log tab content derived from the check summary when local `gh` is unavailable (D6). */
export function cloudCheckLogContent(check: { summary?: string | null }): CheckLog {
  return { text: check.summary?.trim() ?? "", truncated: false };
}

export function CheckLogTab({ entry, visible }: { entry: CheckLogEditorEntry; visible: boolean }) {
  const { check } = entry;
  const isCloud = Boolean(entry.cloud);
  const source = useMemo(() => (isCloud ? null : localGitSource(entry.root)), [isCloud, entry.root]);
  const failed = isFailingCheck(check);
  const [mode, setMode] = useState<"failed" | "full">(failed ? "failed" : "full");
  const [logs, setLogs] = useState<Partial<Record<"failed" | "full", CheckLog>>>(() =>
    isCloud ? { failed: cloudCheckLogContent(check), full: cloudCheckLogContent(check) } : {},
  );
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState("");
  const [matchState, setMatchState] = useState<{ needle: string; mode: "failed" | "full"; index: number }>({
    needle: "",
    mode: failed ? "failed" : "full",
    index: 0,
  });
  const [jumpNonce, setJumpNonce] = useState(0);
  const [viewport, setViewport] = useState({ scrollRow: 0, height: FALLBACK_VIEWPORT_HEIGHT });
  const [notice, setNotice] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const find = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const searchIndexCache = useRef<{ lines: LogLine[]; lower: string[] } | null>(null);
  const keycaps = useShortcutKeycaps();
  const { fontScale } = usePrefs();
  const { resolvedMode } = useTheme();
  const domFontScale = typeof document !== "undefined" ? document.documentElement.dataset.fontScale : undefined;
  const rowHeight = checkLogRowHeight(fontScale !== "md" ? fontScale : (domFontScale ?? fontScale));
  const running = checkBucket(check.state) === "running";
  const log = useMemo(
    () => (isCloud ? cloudCheckLogContent(check) : logs[mode]),
    [isCloud, check.summary, logs, mode],
  );

  useEffect(() => {
    if (isCloud || !source || !visible || running || logs[mode]) return;
    let cancelled = false;
    setError(null);
    source.checkLog!(check.prUrl, check.url, mode === "failed").then((read) => {
      if (!cancelled) setLogs((old) => ({ ...old, [mode]: read }));
    }, (reason) => { if (!cancelled) setError(source.errorMessage(reason)); });
    return () => { cancelled = true; };
    // `logs` is what was read; asking again is `tick`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCloud, source, check.prUrl, check.url, mode, visible, running, tick]);

  const lines = useMemo(() => (log?.text ? parseRunLog(log.text) : []), [log?.text]);
  const steps = useMemo(() => logSteps(lines), [lines]);
  const spanCache = useMemo(
    () => new Map<number, ReturnType<typeof ansiSpans>>(),
    [lines, resolvedMode],
  );
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return EMPTY_MATCHES;
    let lower: string[];
    if (searchIndexCache.current?.lines === lines) {
      lower = searchIndexCache.current.lower;
    } else {
      lower = lines.map((line) => plainLineLower(line.text));
      searchIndexCache.current = { lines, lower };
    }
    const found: number[] = [];
    for (let index = 0; index < lower.length; index++) {
      if (lower[index].includes(needle)) found.push(index);
    }
    return found;
  }, [lines, needle]);
  const matchSet = useMemo(() => (matches.length ? new Set(matches) : EMPTY_MATCH_SET), [matches]);
  const match = matchState.needle === needle && matchState.mode === mode ? matchState.index : 0;
  const activeMatchIndex = matches.length ? Math.min(match, matches.length - 1) : -1;
  const activeMatchLine = activeMatchIndex >= 0 ? matches[activeMatchIndex] : -1;

  const virtual = lines.length > CHECK_LOG_VIRTUALIZE_THRESHOLD;
  const start = virtual
    ? Math.max(0, Math.min(lines.length - 1, viewport.scrollRow - CHECK_LOG_OVERSCAN))
    : 0;
  const end = virtual
    ? Math.min(lines.length, start + Math.ceil(viewport.height / rowHeight) + CHECK_LOG_OVERSCAN * 2)
    : lines.length;
  const topSpacerHeight = virtual ? start * rowHeight : 0;
  const bottomSpacerHeight = virtual ? (lines.length - end) * rowHeight : 0;

  const measureViewport = () => {
    const scroller = body.current;
    if (!scroller) return;
    const bannerHeight = log?.truncated ? CHECK_LOG_TRUNCATED_BANNER_HEIGHT : 0;
    const scrollRow = Math.floor(Math.max(0, scroller.scrollTop - bannerHeight - CHECK_LOG_PADDING_TOP) / rowHeight);
    const height = scroller.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
    setViewport((previous) =>
      previous.scrollRow === scrollRow && previous.height === height
        ? previous
        : { scrollRow, height },
    );
  };

  useEffect(() => {
    const scroller = body.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureViewport);
    observer.observe(scroller);
    measureViewport();
    return () => observer.disconnect();
    // Re-sync viewport offset if the truncated banner mounts or unmounts, or row height scales.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log?.truncated, rowHeight]);

  useLayoutEffect(() => {
    const scroller = body.current;
    if (scroller) scroller.scrollTop = 0;
    setViewport((previous) => (previous.scrollRow === 0 ? previous : { ...previous, scrollRow: 0 }));
  }, [lines]);

  useLayoutEffect(() => {
    if (activeMatchLine < 0) return;
    const scroller = body.current;
    if (!scroller) return;
    if (virtual) {
      const height = scroller.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
      const bannerHeight = log?.truncated ? CHECK_LOG_TRUNCATED_BANNER_HEIGHT : 0;
      const totalHeight = bannerHeight + CHECK_LOG_PADDING_TOP * 2 + lines.length * rowHeight;
      const maxScrollTop = Math.max(0, totalHeight - height);
      const lineTop = bannerHeight + CHECK_LOG_PADDING_TOP + activeMatchLine * rowHeight;
      const targetTop = Math.min(
        maxScrollTop,
        Math.max(0, Math.round(lineTop - height / 2 + rowHeight / 2)),
      );
      scroller.scrollTop = targetTop;
      const scrollRow = Math.floor(Math.max(0, targetTop - bannerHeight - CHECK_LOG_PADDING_TOP) / rowHeight);
      setViewport((previous) =>
        previous.scrollRow === scrollRow && previous.height === height
          ? previous
          : { scrollRow, height },
      );
    }
    const row = scroller.querySelector(`[data-line="${activeMatchLine}"]`);
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "center" });
    }
  }, [activeMatchLine, jumpNonce, lines.length, log?.truncated, rowHeight, virtual]);

  const ms = checkDurationMs(check, Date.now());
  const said = [
    `${checkStateLabel(check.state)}${ms == null ? "" : checkBucket(check.state) === "failed" ? ` after ${durationLabel(ms)}` : checkBucket(check.state) === "passed" ? ` in ${durationLabel(ms)}` : ""}`,
    `run ${check.runId}`,
    check.jobId != null && `job ${check.jobId}`,
  ].filter(Boolean).join(" · ");
  const runUrl = webUrl(check.url);

  const copy = async () => {
    if (!log) return;
    try { await copyText(plainLog(log.text)); setNotice("Log copied"); }
    catch (reason) { setNotice(`Couldn't copy the log: ${source ? source.errorMessage(reason) : String(reason)}`); }
  };
  const rerun = async () => {
    if (!source?.rerunCheck || !source.checkAuthority || rerunning) return;
    setRerunning(true);
    setNotice(null);
    try {
      await source.rerunCheck(check.prUrl, check.url, failed, await source.checkAuthority());
      setNotice(failed ? "Re-run requested for this run's failed jobs." : "Re-run requested.");
    } catch (reason) {
      showRerunFailed({ prNumber: check.prNumber, error: source.errorMessage(reason), runUrl });
    } finally { setRerunning(false); }
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      find.current?.focus();
      find.current?.select();
    }
  };
  const stepLabel = mode === "failed" && steps.length
    ? steps.length === 1 ? `Step · ${steps[0]}` : `${steps.length} steps · ${steps.join(", ")}`
    : steps.length ? `${steps.length} ${steps.length === 1 ? "step" : "steps"}` : "";

  return <div role="region" className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown} data-testid="check-log-tab" aria-label={`Log for ${check.name}`}>
    <div className="flex h-11 shrink-0 items-center gap-2 px-3">
      {failed ? <CircleX className="size-3.5 shrink-0 text-destructive" aria-hidden /> : <CircleCheck className="size-3.5 shrink-0 text-add" aria-hidden />}
      <span className="min-w-0 truncate text-dense font-medium">{check.name}</span>
      <span className="min-w-0 truncate text-support text-faint @max-[360px]:hidden" data-testid="check-log-details">{said}</span>
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <WithTooltip label="Copy log"><Button size="icon-sm" variant="ghost" aria-label="Copy log" disabled={!log?.text} onClick={() => void copy()}><Copy /></Button></WithTooltip>
        {source?.rerunCheck && <Button size="sm" variant="secondary" busy={rerunning} disabled={rerunning || running} onClick={() => void rerun()} title={failed ? "Re-run this run's failed jobs" : "Re-run this run"}>Re-run job</Button>}
        {runUrl && <WithTooltip label="Open on GitHub"><Button size="icon-sm" variant="ghost" aria-label="Open on GitHub" onClick={() => void openExternalWebUrl(runUrl).catch((e) => showError("Open check on GitHub", e))}><ExternalLink /></Button></WithTooltip>}
      </span>
    </div>
    <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-support text-muted-foreground">
      <div role="radiogroup" aria-label="Log shown" className="tx-quiet flex shrink-0 items-center rounded-md p-0.5">
        {failed && <Segment selected={mode === "failed"} onSelect={() => setMode("failed")}>Failed steps</Segment>}
        <Segment selected={mode === "full"} onSelect={() => setMode("full")}>Full log</Segment>
      </div>
      {stepLabel && <span className="min-w-0 truncate text-faint" title={stepLabel} data-testid="check-log-step">{stepLabel}</span>}
      <label className="ml-auto flex h-7 w-[200px] min-w-24 items-center gap-1.5 rounded-md border border-border px-2 text-faint focus-within:border-ring">
        <Search className="size-3 shrink-0" aria-hidden />
        <input ref={find} value={query} onChange={(event) => setQuery(event.target.value)} spellCheck={false} placeholder="Find in log" aria-label="Find in log"
          onKeyDown={(event) => {
            if (event.key === "Enter" && matches.length) {
              event.preventDefault();
              setMatchState((previous) => {
                const current = previous.needle === needle && previous.mode === mode ? previous.index : 0;
                return {
                  needle,
                  mode,
                  index: (current + (event.shiftKey ? matches.length - 1 : 1)) % matches.length,
                };
              });
              setJumpNonce((n) => n + 1);
            }
            if (event.key === "Escape") setQuery("");
          }}
          className="min-w-0 flex-1 bg-transparent text-dense text-foreground outline-none placeholder:text-faint" />
        {needle ? <span className="shrink-0 tabular-nums" aria-live="polite">{matches.length ? `${activeMatchIndex + 1}/${matches.length}` : "0"}</span>
          : <kbd className="shrink-0 rounded border border-border px-1 font-mono text-dense leading-4">{bindingText("mod+f")}</kbd>}
      </label>
    </div>
    {notice && <p role="status" className="shrink-0 px-3 py-1.5 text-support text-muted-foreground">{notice}</p>}
    <div ref={body} onScroll={virtual ? measureViewport : undefined} className="min-h-0 flex-1 overflow-auto bg-terminal scrollbar-thin" data-testid="check-log-body">
      {running ? <p className="p-3 text-support text-muted-foreground">This check is still running. Its log shows here once it finishes.</p>
        : error ? <div role="alert" className="flex items-center gap-2 p-3 text-dense text-destructive">{error}<Button size="sm" variant="outline" onClick={() => setTick((n) => n + 1)}>Retry</Button></div>
        : !log ? <p role="status" className="tx-late p-3 text-support text-muted-foreground">Loading the log…</p>
        : !log.text ? <p className="p-3 text-support text-muted-foreground">{isCloud ? "Full run logs for cloud VMs open on GitHub." : "GitHub has no log output for this check. Open it on GitHub for details."}</p>
        : <>
          {log.truncated && <p className="px-3 pt-2 text-support text-muted-foreground">Showing the last 256 KB. Open on GitHub for the whole log.</p>}
          <pre
            tabIndex={0}
            aria-label="Check log"
            style={virtual ? { lineHeight: `${rowHeight}px` } : undefined}
            className="min-w-fit p-3 font-mono text-dense leading-[1.4] whitespace-pre text-foreground select-text"
          >
            {topSpacerHeight > 0 && <div aria-hidden="true" style={{ height: topSpacerHeight }} />}
            {Array.from({ length: end - start }, (_, offset) => {
              const index = start + offset;
              const text = lines[index].text;
              let spans = spanCache.get(index);
              if (!spans) {
                spans = ansiSpans(text, resolvedMode);
                spanCache.set(index, spans);
              }
              return (
                <LogLineRow
                  key={index}
                  index={index}
                  text={text}
                  spans={spans}
                  needle={matchSet.has(index) ? needle : ""}
                  active={activeMatchLine === index}
                  fixedHeight={virtual ? rowHeight : undefined}
                />
              );
            })}
            {bottomSpacerHeight > 0 && <div aria-hidden="true" style={{ height: bottomSpacerHeight }} />}
          </pre>
        </>}
    </div>
    {failed && <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2" data-testid="check-log-handoff">
      <p className="min-w-0 flex-1 basis-40 text-support text-muted-foreground">{handOffText(Math.max(1, entry.failures))}</p>
      <Button size="sm" onClick={() => requestFixErrors(entry.sessionId, check.prUrl)}>
        {fixChecksLabel(Math.max(1, entry.failures))}<kbd className="ml-1 font-mono text-dense opacity-70">{joinKeycaps(keycaps("session.fixErrors"))}</kbd>
      </Button>
    </div>}
  </div>;
}

function Segment({ selected, onSelect, children }: { selected: boolean; onSelect: () => void; children: ReactNode }) {
  return <button type="button" role="radio" aria-checked={selected} onClick={onSelect}
    className={cn("flex h-6 items-center rounded-sm px-2 text-dense whitespace-nowrap", selected ? "bg-veil-strong text-foreground" : "text-muted-foreground hover:text-foreground")}>{children}</button>;
}

/** A memoized log line in its terminal colours, with what Find in log looks for marked. */
const LogLineRow = memo(function LogLineRow({
  index,
  text,
  spans,
  needle,
  active,
  fixedHeight,
}: {
  index: number;
  text: string;
  spans: readonly { text: string; style: CSSProperties }[];
  needle: string;
  active: boolean;
  fixedHeight: number | undefined;
}) {
  // GitHub's own markers: a group's title faint, an error red.
  const marker: CSSProperties | undefined = /^##\[error\]/.test(text)
    ? { color: "var(--color-destructive, #fa686a)" }
    : /^##\[(group|endgroup)\]/.test(text)
      ? { opacity: 0.6 }
      : undefined;
  return (
    <div
      data-line={index}
      style={fixedHeight !== undefined ? { height: fixedHeight } : undefined}
      className={cn(fixedHeight !== undefined && "overflow-hidden", active && "bg-warning/15")}
    >
      <span style={marker}>
        {spans.map((span, i) => (
          <span key={i} style={span.style}>
            {needle ? highlight(span.text, needle) : span.text}
          </span>
        ))}
      </span>
      {"\n"}
    </div>
  );
});

function highlight(text: string, needle: string): ReactNode {
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
    parts.push(text.slice(from, at), <mark key={at} className="rounded-[2px] bg-warning/40 text-inherit">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}
