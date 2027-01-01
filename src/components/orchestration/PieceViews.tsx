import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Row, Rows } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { PieceStateWord } from "@/components/orchestration/PieceStateMark";
import { MergeStateWord, ModelAndEffort, Prose } from "@/components/orchestration/runParts";
import { SquareArrowOutUpRight } from "@/icons";
import { cn } from "@/lib/cn";
import {
  afterText, currentMerge, durationText, estimateText, holdText, mergeNote, mergeRows, pieceCheck, pieceGroup, pieceMode, pieceNumbers, raisesMode, shownPieceState, stuckText, unresolvedMerge, verifyingText, type MergeRow, type PieceGroup,
} from "@/lib/orchestration";
import { modeLabel } from "@/lib/models";
import { selectSession } from "@/lib/sessions";
import type { Run, RunPiece, RunPlanPiece } from "@/types/orchestration";

/** What every view of a run's pieces is given: the one that is open, and how to open another. */
export interface PieceViewProps {
  run: Run;
  selected: string | null;
  onSelect: (id: string) => void;
}

/** Where a piece's agent will act without being asked, when that needs saying. */
export function modeWarning(run: Run, piece: RunPiece): string | null {
  const mode = pieceMode(run, piece);
  if (piece.readsUntrusted && mode === "bypassPermissions") return "Reads outside text and is never asked before it acts";
  if (piece.readsUntrusted) return "Reads text from outside the repository";
  if (raisesMode(run, piece)) return `Gets more permissions than usual: ${modeLabel(mode)}`;
  return null;
}

/** The line under a piece's title: what it waits for before it starts, what it is at while it works, what came of it after. */
export function pieceNote(run: Run, piece: RunPiece): string {
  const group = pieceGroup(piece);
  if (group === "needsYou" && (piece.state === "blocked" || piece.state === "failed")) return stuckText(run, piece);
  if (piece.state === "verifying") return verifyingText(piece);
  if (piece.state === "queued") return piece.queuedFor && run.limits ? holdText({ limits: run.limits }, piece.queuedFor) : afterText(run, piece, true) ?? "Starts next";
  if (piece.state === "done" || piece.state === "skipped") {
    const passed = piece.state === "done" && pieceCheck(piece)?.outcome === "passed" && pieceCheck(piece)?.review ? "A reviewer passed it." : "";
    const said = piece.note?.trim() ?? "";
    return [said && !/[.!?]$/.test(said) ? `${said}.` : said, passed].filter(Boolean).join(" ");
  }
  return piece.note ?? ((piece.tries?.length ?? 0) > 1 ? `Try ${piece.tries!.length}` : "");
}

/** Up and Down move through the pieces, as in any list of the app; the open panel follows. */
function movePiece(event: KeyboardEvent<HTMLElement>, selected: string | null, onSelect: (id: string) => void) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (!(event.target as HTMLElement).matches("[data-piece] .tx-row-target")) return;
  const targets = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-piece] .tx-row-target")];
  const next = targets[targets.indexOf(event.target as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
  const id = next.closest<HTMLElement>("[data-piece]")?.dataset.piece;
  if (selected && id) onSelect(id);
}

const Num = ({ children }: { children: ReactNode }) => <span className="w-4 text-end text-support text-faint tabular-nums">{children}</span>;
/** A title may take two lines; it is never cut, since it is how a piece is known everywhere. */
const Title = ({ children }: { children: ReactNode }) => <span data-testid="piece-title" className="block whitespace-normal break-words">{children}</span>;

/** The pieces in the order of the plan. Before the run each names what it may change, its model and its estimate; after that, where it stands. */
export function PieceList({ run, selected, onSelect, editable, busy, refused, costOf, onChange, renderSlot }: PieceViewProps & {
  editable: boolean;
  busy: boolean;
  /** The piece the last refused change names. */
  refused?: string;
  /** What a piece's agents have cost so far; `null` with none or no price. */
  costOf: (piece: RunPiece) => string | null;
  onChange: (id: string, patch: Partial<RunPlanPiece>) => void;
  /** Where the open piece goes when it has no column: right under its row. */
  renderSlot: (id: string) => ReactNode;
}) {
  const numbers = pieceNumbers(run);
  return (
    <div onKeyDown={(event) => movePiece(event, selected, onSelect)}>
      <Rows label={editable ? "Plan" : "Pieces"}>
        {run.pieces.map((piece) => {
          const shown = shownPieceState(run, piece);
          const warning = modeWarning(run, piece);
          const cost = costOf(piece);
          const after = afterText(run, piece);
          const note = editable
            ? <span className="flex min-w-0 gap-x-2">
              {after && <span className="shrink-0">{after}</span>}
              {warning ? <span role="note" className="min-w-0 truncate text-warning">{warning}</span> : <span className="min-w-0 truncate" title={piece.owns.join("\n") || undefined}>{piece.owns.length ? `Changes ${piece.owns.join(", ")}` : "Only reads"}</span>}
            </span>
            : <span data-testid="piece-report"><Prose text={pieceNote(run, piece)} /></span>;
          return [
            <Row
              key={piece.id} data-piece={piece.id} data-piece-state={piece.state} data-shown-state={shown} data-refused={refused === piece.id || undefined}
              selected={selected === piece.id} muted={piece.state === "skipped"} onOpen={() => onSelect(piece.id)}
              lead={<Num>{numbers[piece.id]}</Num>} title={<Title>{piece.title}</Title>} note={note}
              className={refused === piece.id ? "tx-piece-refused" : undefined}
              state={editable ? undefined : <span className="block @min-[640px]/page:w-28"><PieceStateWord state={shown} toLead={!!piece.toLead} /></span>}
              meta={editable
                ? <span className="hidden w-20 text-end @min-[640px]/page:block" data-testid="piece-estimate">{estimateText(piece.estimate) ?? ""}</span>
                : <span className="hidden w-12 text-end @min-[480px]/page:block" data-testid="piece-cost">{cost ?? ""}</span>}
              keepActions={editable}
              actions={editable
                ? <span className="flex w-46 [&>button]:w-full"><ModelAndEffort piece={piece} disabled={busy} onChange={(patch) => onChange(piece.id, patch)} /></span>
                : <span className="flex size-6">{piece.worker && (
                  <WithTooltip label="Open session">
                    <Button variant="ghost" size="icon-xs" aria-label={`Open the session of ${piece.title}`} onClick={() => selectSession(piece.worker!.sessionId)}><SquareArrowOutUpRight /></Button>
                  </WithTooltip>
                )}</span>}
            />,
            selected === piece.id && renderSlot(piece.id),
          ];
        })}
      </Rows>
    </div>
  );
}

/** What the check after a piece's merge came to, for the end of its row. */
function checkWord(run: Run, row: MergeRow): string {
  const check = currentMerge(row.piece)?.check;
  if (row.state === "merging") return run.merge?.pending?.after ? "Check running" : "";
  if (!check) return "";
  if (check.passed) return `Check passed in ${durationText(check.millis)}`;
  return check.exitCode != null ? `Check failed, exit code ${check.exitCode}` : "Check did not finish";
}

/** The merge, a row a piece, in the order they are merged: what is in, what stopped, what waits. */
export function MergeList({ run, selected, onSelect, renderSlot }: PieceViewProps & { renderSlot: (id: string) => ReactNode }) {
  const rows = mergeRows(run);
  if (!rows.length) return <p className="py-3 text-body text-muted-foreground">No piece changed a file, so there is nothing to merge.</p>;
  return (
    <div onKeyDown={(event) => movePiece(event, selected, onSelect)}>
      <Rows label="Merge">
        {rows.map((row) => [
          <Row
            key={row.piece.id} data-piece={row.piece.id} data-merge-state={row.state} selected={selected === row.piece.id} muted={row.state === "skipped"} onOpen={() => onSelect(row.piece.id)}
            lead={<Num>{row.number}</Num>} title={<Title>{row.piece.title}</Title>}
            note={<span data-testid="merge-note">{mergeNote(run, row) || pieceNote(run, row.piece)}</span>}
            meta={<span data-testid="merge-check" className="hidden @min-[640px]/page:block">{checkWord(run, row)}</span>}
            state={undefined}
            keepActions actions={<span className="w-28"><MergeStateWord state={row.state} /></span>}
          />,
          selected === row.piece.id && renderSlot(row.piece.id),
        ])}
      </Rows>
    </div>
  );
}

const COLUMNS: { group: PieceGroup; title: string }[] = [
  { group: "needsYou", title: "Needs you" },
  { group: "waiting", title: "Waiting" },
  { group: "working", title: "Working" },
  { group: "settled", title: "Done" },
];

/** The pieces by what they are waiting for, stuck ones first. */
export function PieceBoard({ run, selected, onSelect }: PieceViewProps) {
  const numbers = pieceNumbers(run);
  const groups = useMemo(() => {
    const by: Record<PieceGroup, RunPiece[]> = { needsYou: [], waiting: [], working: [], settled: [] };
    for (const piece of run.pieces) by[pieceGroup(piece)].push(piece);
    return by;
  }, [run.pieces]);
  // The stuck column is there only when something is stuck; the other three keep their place, so nothing jumps as pieces move on.
  const columns = COLUMNS.filter(({ group }) => group !== "needsYou" || groups.needsYou.length > 0);
  return (
    <div data-testid="piece-board" className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-6 @min-[640px]/page:auto-cols-fr @min-[640px]/page:grid-flow-col @min-[640px]/page:grid-cols-none">
      {columns.map(({ group, title }) => (
        <section key={group} aria-label={title} data-group={group} className="flex min-w-0 flex-col gap-2">
          <h3 className={cn("flex h-7 items-center gap-2 text-body font-medium", group === "needsYou" ? "text-warning" : "text-muted-foreground")}>
            {title}{groups[group].length > 0 && <span className="font-normal text-faint tabular-nums">{groups[group].length}</span>}
          </h3>
          <ul className="flex flex-col gap-2">
            {groups[group].map((piece) => (
              <li key={piece.id} data-piece={piece.id}>
                <PieceCard run={run} piece={piece} number={numbers[piece.id]} selected={selected === piece.id} onSelect={onSelect} note />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function PieceCard({ run, piece, number, selected, dimmed = false, note = false, onSelect, className, ...props }: { run: Run; piece: RunPiece; number: number; selected: boolean; dimmed?: boolean; note?: boolean; onSelect: (id: string) => void; className?: string; onMouseEnter?: () => void; onMouseLeave?: () => void; onFocus?: () => void; onBlur?: () => void }) {
  // Accepted, and stopped at its merge: the card says that, not that the piece is done.
  const merge = unresolvedMerge(piece) ? mergeRows(run).find((row) => row.piece.id === piece.id) : undefined;
  const line = !note ? "" : merge ? mergeNote(run, merge) : pieceNote(run, piece);
  return (
    <button
      type="button" {...props} aria-pressed={selected} onClick={() => onSelect(piece.id)}
      className={cn("tx-piece-card flex w-full flex-col gap-1.5 rounded-xl bg-background px-3 py-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/45", dimmed && "opacity-40", className)}
    >
      <span className="flex min-w-0 gap-2 text-body">
        <span className="shrink-0 text-support leading-5 text-faint tabular-nums">{number}</span>
        <span className="line-clamp-2 min-w-0 break-words font-medium text-foreground">{piece.title}</span>
      </span>
      {line && <span className="line-clamp-2 text-support text-muted-foreground"><Prose text={line} /></span>}
      <span className="mt-auto">{merge ? <MergeStateWord state={merge.state} /> : <PieceStateWord state={shownPieceState(run, piece)} toLead={!!piece.toLead} />}</span>
    </button>
  );
}

const CARD = { height: 96, gapY: 16, widest: 208, narrowest: 136 } as const;

/** Cards and gaps as wide as the room lets them be, so the whole map is seen at once where it can be; past the narrowest card it scrolls. */
function mapSizes(room: number, steps: number): { width: number; gap: number } {
  if (!room || steps * (CARD.widest + 56) - 56 <= room) return { width: CARD.widest, gap: 56 };
  return { width: Math.max(CARD.narrowest, Math.floor((room - (steps - 1) * 32) / steps)), gap: 32 };
}

/** Each piece's step: the first it can run in, one past the latest piece it waits for. A plan is checked for loops when it is stored; one that has any still draws. */
export function pieceSteps(pieces: readonly Pick<RunPiece, "id" | "dependsOn">[]): Map<string, number> {
  const byId = new Map(pieces.map((piece) => [piece.id, piece]));
  const steps = new Map<string, number>();
  const stepOf = (id: string, path: ReadonlySet<string>): number => {
    const known = steps.get(id);
    if (known !== undefined) return known;
    if (path.has(id)) return 0;
    const deps = (byId.get(id)?.dependsOn ?? []).filter((on) => byId.has(on));
    const step = deps.length ? 1 + Math.max(...deps.map((on) => stepOf(on, new Set(path).add(id)))) : 0;
    steps.set(id, step);
    return step;
  };
  for (const piece of pieces) stepOf(piece.id, new Set());
  return steps;
}

/** How the pieces depend on each other: what can run at once stands in one column, and a line leads from each piece to those that wait for it. */
export function PieceMap({ run, selected, onSelect }: PieceViewProps) {
  const arrow = useId();
  const [hovered, setHovered] = useState<string | null>(null);
  const numbers = pieceNumbers(run);
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    if (!frame.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setRoom(entry.contentRect.width); });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);
  const { places, width, height, card, gap } = useMemo(() => {
    const steps = pieceSteps(run.pieces);
    const columns: string[][] = [];
    for (const piece of run.pieces) (columns[steps.get(piece.id)!] ??= []).push(piece.id);
    const { width: card, gap } = mapSizes(room, columns.length);
    const tallest = Math.max(...columns.map((column) => column.length));
    const height = tallest * (CARD.height + CARD.gapY) - CARD.gapY;
    const places = new Map<string, { x: number; y: number }>();
    columns.forEach((column, step) => {
      const top = (height - (column.length * (CARD.height + CARD.gapY) - CARD.gapY)) / 2;
      column.forEach((id, index) => places.set(id, { x: step * (card + gap), y: top + index * (CARD.height + CARD.gapY) }));
    });
    return { places, width: columns.length * (card + gap) - gap, height, card, gap };
  }, [run.pieces, room]);
  const focus = hovered ?? selected;
  const edges = run.pieces.flatMap((piece) => piece.dependsOn.filter((on) => places.has(on)).map((on) => ({ from: on, to: piece.id })));
  // With the pointer or the keyboard on a piece, what it has nothing to do with steps back.
  const near = hovered ? new Set([hovered, ...edges.filter((edge) => edge.from === hovered || edge.to === hovered).flatMap((edge) => [edge.from, edge.to])]) : null;
  return (
    <div ref={frame} data-testid="piece-map" className="overflow-x-auto py-2 scrollbar-thin">
      <div className="relative" style={{ width, height }}>
        <svg aria-hidden width={width} height={height} className="pointer-events-none absolute inset-0 overflow-visible">
          <defs><marker id={arrow} viewBox="0 0 6 6" refX="5" refY="3" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0.5 L5 3 L0 5.5" fill="none" stroke="context-stroke" strokeWidth="1" /></marker></defs>
          {edges.map(({ from, to }) => {
            const a = places.get(from)!;
            const b = places.get(to)!;
            const lit = focus === from || focus === to;
            const [x1, y1, x2, y2] = [a.x + card, a.y + CARD.height / 2, b.x - 3, b.y + CARD.height / 2];
            const bend = Math.max(gap / 2, (x2 - x1) / 2);
            return <path key={`${from}-${to}`} data-edge={`${from}>${to}`} d={`M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`} fill="none" markerEnd={`url(#${arrow})`} className={cn("tx-piece-edge", lit && "tx-piece-edge-lit")} />;
          })}
        </svg>
        <ul>
          {run.pieces.map((piece) => {
            const place = places.get(piece.id)!;
            return (
              <li key={piece.id} data-piece={piece.id} className="absolute flex" style={{ left: place.x, top: place.y, width: card, height: CARD.height }}>
                <PieceCard run={run} piece={piece} number={numbers[piece.id]} selected={selected === piece.id} dimmed={!!near && !near.has(piece.id)} onSelect={onSelect} className="h-full"
                  onMouseEnter={() => setHovered(piece.id)} onMouseLeave={() => setHovered(null)} onFocus={() => setHovered(piece.id)} onBlur={() => setHovered(null)} />
                <span className="sr-only">{afterText(run, piece) ?? "Can start at once"}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
