/**
 * Swarm Hive Honeycomb Map, Directed `@mention` Network Graph, and Pixel Bee
 * Avatars (PRO-624).
 *
 * Original React/SVG visualizations for the Swarm panel:
 * - `SwarmMascotAvatar` & `SwarmAllAvatar`: deterministic pixel-art bee tiles
 *   used across Overview, Board, Members, and Graph views.
 * - `SwarmHoneycombGraph`: hexagonal hive map grouping workstreams/threads and
 *   members with perimeter completion arcs, live bee markers, and zoom controls.
 * - `SwarmHiveGraph`: directed `@mention` communication graph with pill nodes,
 *   weighted curved arrows, `@all` expansion, and inactive-member filtering.
 *
 * Built with the semantic tokens so light and dark themes remain balanced.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Minus, Plus } from "@/icons";
import { StatusPinwheel, type PinwheelState } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import {
  getMessageMentions,
  getWorkerEffectiveModel,
  normalizeHandle,
  parseDoneMarker,
  taskStateWord,
  workerStateWord,
  type SwarmGoalThread,
  type SwarmMessage,
  type SwarmOverview,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type { SwarmPlanTask } from "@/lib/swarmClient";

export interface SwarmMentionEdge {
  id: string;
  from: string;
  to: string;
  weight: number;
  directCount: number;
  broadcastCount: number;
}

export interface SwarmHiveGraphProps {
  /** Where a worker runs, when that is not this computer: "Machine · Build box". */
  placeOf?: (worker: SwarmWorker) => string | null;
  workers: readonly SwarmWorker[];
  messages: readonly SwarmMessage[];
  selectedWorker?: string | null;
  onSelectWorker?: (worker: SwarmWorker) => void;
  hideInactive?: boolean;
  expandAll?: boolean;
  className?: string;
}

export interface SwarmHoneycombGraphProps {
  /** Where a worker runs, when that is not this computer: "Machine · Build box". */
  placeOf?: (worker: SwarmWorker) => string | null;
  workers: readonly SwarmWorker[];
  messages?: readonly SwarmMessage[];
  threads?: readonly SwarmGoalThread[];
  tasks?: readonly SwarmPlanTask[];
  overview?: SwarmOverview | null;
  /** When true, derive visible workers and done progress strictly from `messages` up to the current replay point. */
  isReplaying?: boolean;
  selectedWorker?: string | null;
  onSelectWorker?: (worker: SwarmWorker) => void;
  /** A question or approval from this swarm waits on the person right now; only then is `needs_you` work marked so. */
  questionPending?: boolean;
  className?: string;
}

interface BeePalette {
  bg: string;
  body: string;
  stripe: string;
  wing: string;
  accent: string;
  tileBgClass: string;
}

const COORDINATOR_PALETTE: BeePalette = {
  bg: "#231c15",
  body: "#f2b84b",
  stripe: "#2b2117",
  wing: "#f7e3b5",
  accent: "#ffd66b",
  tileBgClass: "bg-warning/15 border-warning/35",
};

const WORKER_PALETTES: readonly BeePalette[] = [
  {
    bg: "#162038",
    body: "#60a5fa",
    stripe: "#172554",
    wing: "#dbeafe",
    accent: "#93c5fd",
    tileBgClass: "bg-accent/15 border-accent/30",
  },
  {
    bg: "#14291e",
    body: "#4ade80",
    stripe: "#14532d",
    wing: "#dcfce7",
    accent: "#86efac",
    tileBgClass: "bg-add/15 border-add/30",
  },
  {
    bg: "#1c1b36",
    body: "#818cf8",
    stripe: "#1e1b4b",
    wing: "#e0e7ff",
    accent: "#a5b4fc",
    tileBgClass: "bg-accent/12 border-hairline-strong",
  },
  {
    bg: "#13292b",
    body: "#2dd4bf",
    stripe: "#134e4a",
    wing: "#ccfbf1",
    accent: "#5eead4",
    tileBgClass: "bg-add/12 border-hairline-strong",
  },
  {
    bg: "#2b1929",
    body: "#f472b6",
    stripe: "#500724",
    wing: "#fce7f3",
    accent: "#f9a8d4",
    tileBgClass: "bg-well border-hairline-strong",
  },
  {
    bg: "#292018",
    body: "#fb923c",
    stripe: "#431407",
    wing: "#ffedd5",
    accent: "#fdba74",
    tileBgClass: "bg-warning/12 border-hairline-strong",
  },
];

function hashHandle(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function getBeePalette(name?: string, isCoordinator = false): BeePalette {
  const handle = name ? normalizeHandle(name) : "";
  if (isCoordinator || handle === "coordinator") return COORDINATOR_PALETTE;
  if (!handle) return WORKER_PALETTES[0];
  return WORKER_PALETTES[hashHandle(handle) % WORKER_PALETTES.length];
}

/** Pure SVG pixel-art bee glyph (16x16 viewBox) suitable for inline HTML and SVG canvases. */
function PixelBeeGlyph({
  palette,
  isCoordinator = false,
  x = 0,
  y = 0,
  size = 16,
  sleeping = false,
}: {
  palette: BeePalette;
  isCoordinator?: boolean;
  x?: number;
  y?: number;
  size?: number;
  sleeping?: boolean;
}) {
  const scale = size / 16;
  return (
    <g transform={`translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(4)})`} shapeRendering="crispEdges">
      {/* Wings */}
      <rect x="4" y="2" width="3" height="2" fill={palette.wing} opacity={0.82} />
      <rect x="9" y="2" width="3" height="2" fill={palette.wing} opacity={0.82} />
      <rect x="5" y="4" width="2" height="1" fill={palette.wing} opacity={0.55} />
      <rect x="9" y="4" width="2" height="1" fill={palette.wing} opacity={0.55} />
      {/* Crown accent for coordinator */}
      {isCoordinator && <rect x="7" y="1" width="2" height="1" fill={palette.accent} />}
      {/* Antenna */}
      <rect x="11" y="4" width="1" height="1" fill={palette.accent} />
      <rect x="12" y="3" width="1" height="1" fill={palette.accent} />
      {/* Body */}
      <rect x="3" y="6" width="10" height="6" fill={palette.body} />
      <rect x="4" y="5" width="8" height="1" fill={palette.body} />
      <rect x="4" y="12" width="8" height="1" fill={palette.body} />
      {/* Stripes */}
      <rect x="5" y="5" width="2" height="8" fill={palette.stripe} />
      <rect x="9" y="5" width="2" height="8" fill={palette.stripe} />
      {/* Stinger & Eye */}
      <rect x="2" y="8" width="1" height="2" fill={palette.stripe} />
      <rect x="12" y="7" width="1" height="2" fill="#0f1115" />
      {sleeping && (
        <g opacity={0.75}>
          <rect x="1" y="1" width="2" height="1" fill={palette.wing} />
          <rect x="2" y="2" width="1" height="1" fill={palette.wing} />
          <rect x="1" y="3" width="2" height="1" fill={palette.wing} />
        </g>
      )}
    </g>
  );
}

/**
 * Crisp pixel-art bee avatar tile used across Swarm Overview, Board, Members,
 * and header/drawer badges.
 */
export function SwarmMascotAvatar({
  name,
  state,
  isCoordinator = false,
  size = 24,
  variant = "tile",
  className,
}: {
  name?: string;
  state?: SwarmWorkerState;
  isCoordinator?: boolean;
  size?: number;
  variant?: "tile" | "inline";
  className?: string;
}) {
  const coord = isCoordinator || normalizeHandle(name ?? "") === "coordinator";
  const palette = getBeePalette(name, coord);
  const sleeping = state === "waiting" || state === "stopped";
  const glyphSize =
    variant === "inline" ? Math.max(12, size) : Math.max(12, Math.round(size * 0.72));

  if (variant === "inline") {
    return (
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        width={glyphSize}
        height={glyphSize}
        className={cn("shrink-0", state === "killed" && "opacity-50 grayscale", className)}
      >
        <PixelBeeGlyph palette={palette} isCoordinator={coord} size={16} sleeping={sleeping} />
      </svg>
    );
  }

  return (
    <span
      aria-hidden
      style={{
        width: size,
        height: size,
        backgroundColor: palette.bg,
      }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-hairline-strong/80",
        state === "killed" && "opacity-50 grayscale",
        className,
      )}
    >
      <svg viewBox="0 0 16 16" width={glyphSize} height={glyphSize}>
        <PixelBeeGlyph palette={palette} isCoordinator={coord} size={16} sleeping={sleeping} />
      </svg>
    </span>
  );
}

/** 3-bee mini cluster tile for the "All" filter tile in Overview's "The team" section. */
export function SwarmAllAvatar({
  size = 44,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-hairline-strong bg-well",
        className,
      )}
    >
      <svg viewBox="0 0 36 36" width={Math.round(size * 0.84)} height={Math.round(size * 0.84)}>
        <PixelBeeGlyph palette={WORKER_PALETTES[0]} x={2} y={4} size={15} />
        <PixelBeeGlyph palette={WORKER_PALETTES[1]} x={18} y={3} size={15} />
        <PixelBeeGlyph palette={COORDINATOR_PALETTE} isCoordinator x={10} y={17} size={16} />
      </svg>
    </span>
  );
}

/** Resolve a mention handle against the roster (exact match or numbered group prefix like `@worker` -> `worker-1`). */
function resolveMentionTargets(handle: string, rosterHandles: readonly string[]): string[] {
  if (rosterHandles.includes(handle)) return [handle];
  const prefix = `${handle}-`;
  return rosterHandles.filter((candidate) => {
    if (!candidate.startsWith(prefix)) return false;
    const suffix = candidate.slice(prefix.length);
    return /^[1-9]\d*$/.test(suffix);
  });
}

/** Aggregate directed `@mention` edges (`from -> to`) from board messages. */
export function buildMentionGraphEdges(
  workers: readonly SwarmWorker[],
  messages: readonly SwarmMessage[],
  includeBroadcast = true,
): SwarmMentionEdge[] {
  const rosterHandles = workers.map((w) => normalizeHandle(w.name)).filter(Boolean);
  const rosterSet = new Set(rosterHandles);
  const edges = new Map<string, SwarmMentionEdge>();

  const bump = (from: string, to: string, isBroadcast: boolean) => {
    if (!from || !to || from === to || !rosterSet.has(from) || !rosterSet.has(to)) return;
    const key = `${from}->${to}`;
    const existing = edges.get(key);
    if (existing) {
      existing.weight += 1;
      if (isBroadcast) existing.broadcastCount += 1;
      else existing.directCount += 1;
    } else {
      edges.set(key, {
        id: key,
        from,
        to,
        weight: 1,
        directCount: isBroadcast ? 0 : 1,
        broadcastCount: isBroadcast ? 1 : 0,
      });
    }
  };

  for (const msg of messages) {
    const sender = normalizeHandle(msg.sender);
    if (!rosterSet.has(sender)) continue;
    const mentions = getMessageMentions(msg);
    for (const mention of mentions) {
      if (mention === "all") {
        if (!includeBroadcast) continue;
        for (const target of rosterHandles) {
          if (target !== sender) bump(sender, target, true);
        }
      } else {
        for (const target of resolveMentionTargets(mention, rosterHandles)) {
          bump(sender, target, false);
        }
      }
    }
  }

  return [...edges.values()].sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
}

function shortHandle(handle: string, maxLen = 14): string {
  return handle.length > maxLen ? `${handle.slice(0, maxLen - 1)}…` : handle;
}

/** Centre to centre of workers that stand three in a row. */
const CLOSE_PITCH = 44;

/**
 * Names for workers that have little room: a start that several of them share,
 * such as "review-", is left out, since cut names would then all read the same.
 */
export function tellingNames(handles: readonly string[]): string[] {
  const start = (handle: string) => handle.slice(0, handle.indexOf("-") + 1);
  const short = handles.map((handle) => {
    const shared = start(handle) !== "" && handles.filter((other) => start(other) === start(handle)).length > 1;
    return shared ? handle.slice(start(handle).length) || handle : handle;
  });
  // "ui-fix" beside "api-fix" would both read "fix": those keep their whole name.
  return short.map((name, i) => (short.filter((other) => other === name).length > 1 ? handles[i]! : name));
}

/** A place's name alone, cut to stand under a worker in a drawing; the whole of it is in the title. */
const shortPlace = (place: string) => shortHandle(place.split(" · ")[1] ?? place, 16);

/** Compute vertices for a flat-top hexagon centered at `(cx, cy)` with circumradius `r`,
 * starting at the top-left vertex (-120°) so perimeter progress sweeps clockwise across the top edge first. */
function flatHexVertices(cx: number, cy: number, r: number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < 6; i++) {
    const angle = (-2 * Math.PI) / 3 + (Math.PI / 3) * i;
    pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
  }
  return pts;
}

function pointsToString(pts: ReadonlyArray<[number, number]>): string {
  return pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
}

function wrapHexTitle(title: string, maxChars = 18): string[] {
  const cleaned = title.trim().replace(/\s+/g, " ");
  if (!cleaned) return ["Team"];
  if (cleaned.length <= maxChars) return [cleaned];

  const words = cleaned.split(" ");
  if (words.length === 1) return [`${cleaned.slice(0, maxChars - 1)}…`];

  // Find a balanced two-line split so short trailing words/numbers (e.g. "Batch 1") never sit orphaned.
  let bestSplit = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i += 1) {
    const left = words.slice(0, i).join(" ");
    const right = words.slice(i).join(" ");
    const overflow = Math.max(0, left.length - maxChars) + Math.max(0, right.length - maxChars);
    const orphanPenalty = right.length <= 2 ? 20 : 0;
    const score = overflow * 10 + Math.abs(left.length - right.length) + orphanPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestSplit = i;
    }
  }

  const line1Raw = words.slice(0, bestSplit).join(" ");
  const line2Raw = words.slice(bestSplit).join(" ");
  const clamp = (text: string) =>
    text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
  return [clamp(line1Raw), clamp(line2Raw)];
}

interface HiveClusterCell {
  id: string;
  title: string;
  subtitle: string;
  /** The workstream's state as the shared status pinwheel draws it; none for queued work. */
  status?: PinwheelState | null;
  progressRatio: number;
  isHub: boolean;
  workers: SwarmWorker[];
  x: number;
  y: number;
  r: number;
}

/** The smallest type in the drawing, in the reader's pixels: the same 12 as everywhere else. */
const LABEL_PX = 12;
/**
 * The label size in the drawing's own units. The drawing is fitted to its panel, so a size written into it shrinks with
 * it: this gives back what the fit takes. Past 15 units a label would leave its hexagon; the drawing then stops shrinking.
 */
export function labelUnits(scale: number): number {
  return scale > 0 ? Math.min(15, Math.max(LABEL_PX, LABEL_PX / scale)) : LABEL_PX;
}

/** How far a drawing is shrunk to fit its box; 0 until the box has been measured. */
function useFit<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setBox({ width: Math.round(entry.contentRect.width) || 0, height: Math.round(entry.contentRect.height) || 0 }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, box] as const;
}

function buildHiveClusterCells(
  workers: readonly SwarmWorker[],
  threads: readonly SwarmGoalThread[] | undefined,
  tasks: readonly SwarmPlanTask[] | undefined,
  overview: SwarmOverview | null | undefined,
  messages: readonly SwarmMessage[] = [],
  isReplaying = false,
  questionPending = false,
): { cells: HiveClusterCell[]; viewBox: string; viewWidth: number; viewHeight: number } {
  const hexR = 98;
  const workerByHandle = new Map(workers.map((w) => [normalizeHandle(w.name), w]));
  const coordinator =
    workers.find((w) => normalizeHandle(w.name) === "coordinator") ?? workers[0] ?? null;
  const nonCoordWorkers = workers.filter((w) => w !== coordinator);

  // During replay, only workers that have appeared (posted or been mentioned) up to this point are shown,
  // and tasks count as done once an owner has posted a [done] report in the replayed slice.
  const seenHandles = new Set<string>(["coordinator"]);
  const doneHandles = new Set<string>();
  if (isReplaying) {
    for (const msg of messages) {
      const sender = normalizeHandle(msg.sender);
      if (sender) {
        seenHandles.add(sender);
        if (parseDoneMarker(msg.text)) doneHandles.add(sender);
      }
      for (const m of getMessageMentions(msg)) {
        if (m === "all") {
          for (const w of nonCoordWorkers) seenHandles.add(normalizeHandle(w.name));
        } else {
          seenHandles.add(m);
        }
      }
    }
  }
  const isWorkerVisible = (w: SwarmWorker) =>
    !isReplaying || seenHandles.has(normalizeHandle(w.name));
  const isTaskDoneNow = (t: { state?: string; owners: readonly string[] }) =>
    isReplaying
      ? t.owners.some((o) => doneHandles.has(normalizeHandle(o)))
      : t.state === "done";

  const overviewTasks = overview?.tasks ?? [];
  const overviewThreads = overview?.threads ?? [];

  // Derive workstream cells from overview threads or board threads when present
  const workstreams: Array<{
    id: string;
    title: string;
    done: number;
    total: number;
    needsYou?: number;
    review?: number;
    status?: PinwheelState | null;
    workers: SwarmWorker[];
  }> = [];

  if (overviewThreads.length > 0) {
    const taskMap = new Map(overviewTasks.map((t) => [t.id, t]));
    const assignedHandles = new Set<string>();

    for (const th of overviewThreads) {
      const thTasks = th.tasks
        .map((id) => taskMap.get(id))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      const done = thTasks.filter((t) => isTaskDoneNow(t)).length;
      const total = thTasks.length;
      // `needs_you` work waits on the person only while a question is pending; otherwise it is queued.
      // A replayed frame knows only which tasks were done by then, not their other states.
      const needsYou =
        questionPending && !isReplaying ? thTasks.filter((t) => t.state === "needs_you").length : 0;
      const has = (state: string) => !isReplaying && thTasks.some((t) => t.state === state);
      const status: PinwheelState | null =
        total > 0 && done === total
          ? "done"
          : has("failed")
            ? "failed"
            : needsYou > 0
              ? "needs-you"
              : has("active")
                ? "working"
                : has("review")
                  ? "subagent"
                  : has("blocked")
                    ? "stopped"
                    : null;
      const ownerSet = new Set<string>();
      for (const t of thTasks) {
        for (const o of t.owners) {
          const h = normalizeHandle(o);
          if (h && h !== "coordinator" && workerByHandle.has(h)) {
            ownerSet.add(h);
            assignedHandles.add(h);
          }
        }
      }
      workstreams.push({
        id: th.id,
        title: th.title,
        done,
        total,
        needsYou,
        review: isReplaying ? 0 : thTasks.filter((t) => t.state === "review").length,
        status,
        workers: [...ownerSet]
          .map((h) => workerByHandle.get(h)!)
          .filter(isWorkerVisible),
      });
    }

    // Place any unassigned non-coordinator workers (e.g. retired helpers) into a dedicated "Other" cell.
    const remaining = nonCoordWorkers.filter(
      (w) => !assignedHandles.has(normalizeHandle(w.name)),
    );
    if (remaining.length > 0) {
      const visibleRemaining = remaining.filter(isWorkerVisible);
      workstreams.push({
        id: "other",
        title: "Other",
        // They own no task here, so there is nothing to count as done.
        done: 0,
        total: 0,
        workers: visibleRemaining,
      });
    }
  } else if (threads && threads.length > 0) {
    const remaining = [...nonCoordWorkers];
    for (const th of threads) {
      const thTasks = (tasks ?? []).filter((t) => (t.threadId ?? "general") === th.id);
      const done = thTasks.filter((t) => t.status === "done" || t.status === "skipped").length;
      const total = thTasks.length;
      const matched: SwarmWorker[] = [];
      for (const w of nonCoordWorkers) {
        const handle = normalizeHandle(w.name);
        const ownsThread =
          w.activeThreadId === th.id ||
          normalizeHandle(th.ownerWorker ?? "") === handle ||
          thTasks.some((t) => normalizeHandle(t.owner ?? "") === handle);
        if (ownsThread) {
          matched.push(w);
          const idx = remaining.indexOf(w);
          if (idx >= 0) remaining.splice(idx, 1);
        }
      }
      workstreams.push({
        id: th.id,
        title: th.title,
        done,
        total,
        status: th.status === "completed" ? "done" : null,
        workers: matched,
      });
    }
    if (remaining.length > 0 && workstreams.length > 0) {
      workstreams[0].workers.push(...remaining);
    }
  }

  // Total tasks across swarm for the Coordinator hub cell
  const totalTasksCount =
    overviewTasks.length > 0 ? overviewTasks.length : (tasks?.length ?? 0);
  const doneTasksCount =
    overviewTasks.length > 0
      ? overviewTasks.filter((t) => isTaskDoneNow(t)).length
      : isReplaying
        ? (tasks ?? []).filter((t) => t.owner && doneHandles.has(normalizeHandle(t.owner))).length
        : (tasks ?? []).filter((t) => t.status === "done" || t.status === "skipped").length;

  const rawCells: HiveClusterCell[] = [];

  if (workstreams.length > 0) {
    // Organic honeycomb positioning matching reference:
    // Hub sits bottom-center (or center when 3+ streams), streams flank upper-left / upper-right / around
    const dx = hexR * 1.54;
    const dy = hexR * Math.sqrt(3) * 0.52;

    const hubSubtitle =
      totalTasksCount > 0
        ? `${doneTasksCount} of ${totalTasksCount} tasks done`
        : `${workers.length} ${workers.length === 1 ? "member" : "members"}`;

    const slotCoords: Array<[number, number]> =
      workstreams.length === 1
        ? [[-dx, -dy]]
        : workstreams.length === 2
          ? [
              [-dx, -dy],
              [dx, -dy],
            ]
          : [
              [-dx, -dy],
              [dx, -dy],
              [0, -dy * 2],
              [-dx, dy],
              [dx, dy],
              [0, dy * 2],
            ];

    workstreams.forEach((ws, idx) => {
      const [x, y] = slotCoords[idx] ?? [
        dx * 1.8 * Math.cos((idx * Math.PI) / 3),
        dy * 2 * Math.sin((idx * Math.PI) / 3),
      ];
      rawCells.push({
        id: ws.id,
        title: ws.title,
        subtitle: [
          ws.total > 0 ? `${ws.done}/${ws.total}` : `${ws.workers.length} ${ws.workers.length === 1 ? "member" : "members"}`,
          ws.review ? `${ws.review} to review` : null,
          ws.needsYou ? `${ws.needsYou} ${ws.needsYou === 1 ? "needs" : "need"} you` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        status: ws.status ?? null,
        progressRatio: ws.total > 0 ? ws.done / ws.total : 0,
        isHub: false,
        workers: ws.workers,
        x,
        y,
        r: hexR,
      });
    });

    rawCells.push({
      id: "coordinator-hub",
      title: coordinator ? "Main agent" : "Team",
      subtitle: hubSubtitle,
      progressRatio: totalTasksCount > 0 ? doneTasksCount / totalTasksCount : 0,
      isHub: true,
      workers: coordinator ? [coordinator] : [],
      x: 0,
      y: workstreams.length <= 2 ? dy * 0.65 : 0,
      r: hexR,
    });
  } else {
    // Fallback when no threads exist: clean 1-cell-per-worker honeycomb
    const dx = hexR * 1.54;
    const dy = hexR * Math.sqrt(3) * 0.52;
    const ordered = coordinator ? [coordinator, ...nonCoordWorkers] : [...workers];
    const coords: Array<[number, number]> = [
      [0, 0],
      [-dx, -dy],
      [dx, -dy],
      [0, -dy * 2],
      [-dx, dy],
      [dx, dy],
      [0, dy * 2],
    ];
    ordered.forEach((w, idx) => {
      const handle = normalizeHandle(w.name);
      const [x, y] = coords[idx] ?? [
        dx * 1.9 * Math.cos((idx * Math.PI) / 3),
        dy * 2.1 * Math.sin((idx * Math.PI) / 3),
      ];
      rawCells.push({
        id: `worker-${handle}`,
        title: handle === "coordinator" ? "Main agent" : `@${shortHandle(handle, 12)}`,
        subtitle: workerStateWord(w.state),
        // The green line counts finished work: how far a working agent is, nobody knows.
        progressRatio: w.state === "done" ? 1 : 0,
        isHub: handle === "coordinator",
        workers: [w],
        x,
        y,
        r: hexR * 0.88,
      });
    });
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const c of rawCells) {
    minX = Math.min(minX, c.x - c.r - 16);
    maxX = Math.max(maxX, c.x + c.r + 16);
    minY = Math.min(minY, c.y - c.r - 16);
    maxY = Math.max(maxY, c.y + c.r + 16);
  }
  const width = Math.max(380, maxX - minX);
  const height = Math.max(230, maxY - minY);
  const offsetX = (width - (maxX - minX)) / 2 - minX;
  const offsetY = (height - (maxY - minY)) / 2 - minY;

  return {
    cells: rawCells.map((c) => ({ ...c, x: c.x + offsetX, y: c.y + offsetY })),
    viewBox: `0 0 ${width.toFixed(0)} ${height.toFixed(0)}`,
    viewWidth: width,
    viewHeight: height,
  };
}

/**
 * Hexagonal Hive map: workstream/thread cells with green completion perimeter
 * strokes and live pixel-bee worker icons inside each cell.
 */
export function SwarmHoneycombGraph({
  placeOf,
  workers,
  messages = [],
  threads,
  tasks,
  overview,
  isReplaying = false,
  selectedWorker = null,
  onSelectWorker,
  questionPending = false,
  className,
}: SwarmHoneycombGraphProps) {
  const [zoom, setZoom] = useState(1);
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null);
  const activeHandle = hoveredHandle ?? (selectedWorker ? normalizeHandle(selectedWorker) : null);

  const failedHandles = useMemo(() => {
    const failed = new Set<string>();
    for (const t of overview?.tasks ?? []) {
      if (t.state === "failed") {
        for (const o of t.owners) failed.add(normalizeHandle(o));
      }
    }
    return failed;
  }, [overview?.tasks]);

  const [stage, stageBox] = useFit<HTMLDivElement>();
  const { cells, viewBox, viewWidth, viewHeight } = useMemo(
    () =>
      buildHiveClusterCells(workers, threads, tasks, overview, messages, isReplaying, questionPending),
    [workers, threads, tasks, overview, messages, isReplaying, questionPending],
  );

  const latestMessage = messages[messages.length - 1] ?? null;
  const currentReplaySeq = latestMessage?.seq ?? 0;
  const latestActiveHandles = useMemo(() => {
    const active = new Set<string>();
    if (!latestMessage) return active;
    const sender = normalizeHandle(latestMessage.sender);
    if (sender) active.add(sender);
    for (const m of getMessageMentions(latestMessage)) {
      if (m === "all") {
        for (const w of workers) active.add(normalizeHandle(w.name));
      } else {
        active.add(m);
      }
    }
    return active;
  }, [latestMessage, workers]);

  const donePostSeqByHandle = useMemo(() => {
    const map = new Map<string, number>();
    for (const msg of messages) {
      if (parseDoneMarker(msg.text)) {
        const sender = normalizeHandle(msg.sender);
        if (sender) map.set(sender, Math.max(map.get(sender) ?? 0, msg.seq));
      }
    }
    return map;
  }, [messages]);

  const effectiveWorkerState = (w: SwarmWorker): SwarmWorker["state"] => {
    if (!isReplaying) return w.state;
    const handle = normalizeHandle(w.name);
    if (latestActiveHandles.has(handle)) return "working";
    const doneSeq = donePostSeqByHandle.get(handle);
    if (w.state === "killed" && doneSeq !== undefined && currentReplaySeq > doneSeq) {
      return "killed";
    }
    return "waiting";
  };

  // Determine ALL targets of the latest message for curved multi-recipient message arcs
  const latestBeams = useMemo(() => {
    const last = messages[messages.length - 1];
    if (!last) return [] as Array<{ from: string; to: string }>;
    const from = normalizeHandle(last.sender);
    if (!from) return [] as Array<{ from: string; to: string }>;
    const rawMentions = getMessageMentions(last);
    const expanded = new Set<string>();
    for (const m of rawMentions) {
      if (m === "all") {
        for (const w of workers) {
          const h = normalizeHandle(w.name);
          if (h && h !== from) expanded.add(h);
        }
      } else if (m !== from) {
        expanded.add(m);
      }
    }
    return [...expanded].map((to) => ({ from, to }));
  }, [messages, workers]);

  // Pre-compute bee slot positions across all cells so message beams and waiting connectors link exact centers.
  const beeLayout = useMemo(() => {
    const centers = new Map<string, { x: number; y: number }>();
    const cellSlots = new Map<
      string,
      {
        visible: Array<{ worker: SwarmWorker; bx: number; by: number; beeSize: number }>;
        overflow: number;
        overflowPos: { x: number; y: number } | null;
        cols: number;
      }
    >();

    for (const cell of cells) {
      const maxVisible = cell.isHub ? 1 : 5;
      const visibleWorkers = cell.workers.slice(0, maxVisible);
      const overflow = Math.max(0, cell.workers.length - maxVisible);
      const count = visibleWorkers.length;
      const totalSlots = count + (overflow > 0 ? 1 : 0);
      const cols = cell.isHub ? 1 : totalSlots <= 2 ? Math.max(1, totalSlots) : 3;
      const beeSize = cell.isHub ? 32 : totalSlots > 2 ? 18 : 22;
      // Two bees leave room for their names; more stand closer, with short names between the rows where they can be read.
      const gapX = totalSlots > 2 ? CLOSE_PITCH - beeSize : 46;
      const gapY = 17;

      const slotOrigin = (idx: number) => {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const rowCount = Math.min(cols, totalSlots - row * cols);
        const bx = cell.isHub
          ? cell.x - beeSize / 2
          : cell.x + (col - (rowCount - 1) / 2) * (beeSize + gapX) - beeSize / 2;
        const by = cell.isHub
          ? cell.y - 34
          : cell.y + 4 + row * (beeSize + gapY);
        return { bx, by };
      };

      const slots = visibleWorkers.map((w, idx) => {
        const { bx, by } = slotOrigin(idx);
        centers.set(normalizeHandle(w.name), { x: bx + beeSize / 2, y: by + beeSize / 2 });
        return { worker: w, bx, by, beeSize };
      });

      const overflowPos =
        overflow > 0
          ? (() => {
              const { bx, by } = slotOrigin(visibleWorkers.length);
              return { x: bx + beeSize / 2, y: by + beeSize * 0.72 };
            })()
          : null;

      cellSlots.set(cell.id, { visible: slots, overflow, overflowPos, cols });
    }

    return { centers, cellSlots };
  }, [cells]);

  const waitingConnectors = useMemo(() => {
    const coordCenter = beeLayout.centers.get("coordinator");
    if (!coordCenter) return [];
    const list: Array<{ handle: string; from: { x: number; y: number }; to: { x: number; y: number } }> = [];
    for (const w of workers) {
      const handle = normalizeHandle(w.name);
      if (w.state !== "blocked" || handle === "coordinator") continue;
      const pos = beeLayout.centers.get(handle);
      if (pos) list.push({ handle, from: pos, to: coordCenter });
    }
    return list;
  }, [workers, beeLayout]);

  if (workers.length === 0) {
    return (
      <div
        data-testid="swarm-honeycomb-empty"
        className={cn(
          "flex h-full min-h-48 items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        No agents yet.
      </div>
    );
  }

  // Never drawn smaller than this, so that its labels stay readable; the stage scrolls instead.
  const smallest = 0.8 * Math.min(1, zoom);
  const unit = labelUnits(stageBox.width && Math.max(smallest, Math.min((stageBox.width * zoom) / viewWidth, (Math.min(stageBox.height, 416) * zoom) / viewHeight)));
  const lineHeight = unit * 1.2;
  return (
    <div
      data-testid="swarm-hive-honeycomb"
      className={cn("flex min-h-0 flex-1 flex-col gap-2", className)}
    >
      {/* Subtle zoom controls aligned top-right like reference */}
      <div className="flex items-center justify-end gap-0.5 text-muted-foreground">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.15).toFixed(2))))}
          aria-label="Zoom out"
          title="Zoom out"
          className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-well hover:text-foreground"
        >
          <Minus aria-hidden className="size-3" />
        </button>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
          aria-label="Zoom in"
          title="Zoom in"
          className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-well hover:text-foreground"
        >
          <Plus aria-hidden className="size-3" />
        </button>
        <button
          type="button"
          onClick={() => setZoom(1)}
          aria-label="Reset zoom"
          title="Reset zoom"
          className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-well hover:text-foreground"
        >
          <Maximize2 aria-hidden className="size-3" />
        </button>
      </div>

      {/* Honeycomb SVG stage */}
      {/* Zoom sizes the graph rather than scaling it: a scaled box keeps its layout size, so a centred scale spills
          past the left and top edges where no scrollbar reaches. A box that really grows overflows right and down,
          and auto margins (not justify-center) keep it centred while it fits and scrollable once it does not. */}
      <div className="relative flex min-h-56 flex-1 overflow-auto scrollbar-thin" data-testid="swarm-honeycomb-stage" ref={stage}>
        <svg
          role="img"
          aria-label="Agents of the team"
          viewBox={viewBox}
          style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%`, minWidth: Math.round(viewWidth * smallest), minHeight: Math.round(viewHeight * smallest), maxHeight: `${Math.round(zoom * 260) / 10}rem` }}
          className="m-auto shrink-0 select-none"
        >
          <defs>
            <marker
              id="swarm-arc-arrow"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1 L 7 4 L 1 7 z" className="fill-accent" />
            </marker>
          </defs>
          <g data-testid="swarm-honeycomb-cells">
            {cells.map((cell) => {
              const pts = flatHexVertices(cell.x, cell.y, cell.r);
              const perimeter = cell.r * 6;
              const progressLen = Math.max(0, Math.min(1, cell.progressRatio)) * perimeter;
              const titleLines = wrapHexTitle(cell.title, unit > 13 ? 15 : 17);
              const hasSelectedWorker = cell.workers.some(
                (w) => normalizeHandle(w.name) === activeHandle,
              );
              const isCellSelected = selectedCellId === cell.id;
              const slotInfo = beeLayout.cellSlots.get(cell.id) ?? {
                visible: [],
                overflow: 0,
                overflowPos: null,
                cols: 1,
              };
              const handles = slotInfo.visible.map(({ worker }) => worker.name);
              const names = slotInfo.cols < 3
                ? handles.map((name) => shortHandle(name, handles.length === 2 ? 9 : 14))
                : tellingNames(handles).map((name) => shortHandle(name, Math.max(3, Math.floor((CLOSE_PITCH - 2) / (unit * 0.56)))));

              return (
                <g
                  key={cell.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`${cell.title}, ${cell.subtitle}`}
                  aria-pressed={isCellSelected}
                  data-testid={`swarm-honeycomb-group-${cell.id}`}
                  data-selected={isCellSelected ? "true" : "false"}
                  className="cursor-pointer outline-none"
                  onClick={() => setSelectedCellId((prev) => (prev === cell.id ? null : cell.id))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedCellId((prev) => (prev === cell.id ? null : cell.id));
                    } else if (e.key === "Escape" && isCellSelected) {
                      setSelectedCellId(null);
                    }
                  }}
                >
                  {/* Hex base polygon */}
                  <polygon
                    points={pointsToString(pts)}
                    className={cn(
                      isCellSelected
                        ? "fill-accent/12 stroke-accent"
                        : cell.progressRatio >= 1
                          ? "fill-add/10 stroke-hairline-strong"
                          : "fill-card/90 stroke-hairline-strong",
                      !isCellSelected && hasSelectedWorker && "stroke-accent",
                    )}
                    strokeWidth={isCellSelected ? 2.2 : hasSelectedWorker ? 1.8 : 1.25}
                  />

                  {/* Green completion progress perimeter */}
                  {progressLen > 0 && (
                    <polygon
                      points={pointsToString(pts)}
                      fill="none"
                      className="stroke-add"
                      strokeWidth={2.2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={`${progressLen.toFixed(1)} ${perimeter.toFixed(1)}`}
                    />
                  )}

                  {/* Cell title & counter */}
                  {cell.isHub ? (
                    <>
                      <text
                        x={cell.x}
                        y={cell.y + 14}
                        textAnchor="middle"
                        fontSize={unit}
                        className="fill-foreground font-medium"
                      >
                        {cell.title}
                      </text>
                      <text
                        x={cell.x}
                        y={cell.y + 14 + lineHeight}
                        textAnchor="middle"
                        fontSize={unit}
                        className="fill-muted-foreground"
                      >
                        {cell.subtitle}
                      </text>
                    </>
                  ) : (
                    <>
                      {cell.status && (
                        <g
                          data-testid={`swarm-honeycomb-status-${cell.id}`}
                          transform={`translate(${cell.x - 6} ${cell.y - cell.r * 0.78})`}
                        >
                          <StatusPinwheel state={cell.status} decorative svgSize={12} />
                        </g>
                      )}
                      {titleLines.map((line, i) => (
                        <text
                          key={line + i}
                          x={cell.x}
                          y={cell.y - cell.r * 0.5 + i * lineHeight}
                          textAnchor="middle"
                          fontSize={unit}
                          className="fill-foreground font-medium"
                        >
                          {line}
                        </text>
                      ))}
                      <text
                        x={cell.x}
                        y={cell.y - cell.r * 0.5 + titleLines.length * lineHeight}
                        textAnchor="middle"
                        fontSize={unit}
                        className="fill-muted-foreground"
                      >
                        {cell.subtitle}
                      </text>
                    </>
                  )}

                  {/* Bees placed neatly inside the cell with handle labels */}
                  {slotInfo.visible.length > 0 ? (
                    <>
                      {slotInfo.visible.map(({ worker: w, bx, by, beeSize }, slot) => {
                        const handle = normalizeHandle(w.name);
                        const isCoord = handle === "coordinator";
                        const palette = getBeePalette(w.name, isCoord);
                        const isSelected = activeHandle === handle;
                        const model = getWorkerEffectiveModel(w);
                        const isBeamSource = latestBeams.some((b) => b.from === handle);
                        const renderState = effectiveWorkerState(w);
                        const isRetired = renderState === "killed";
                        // Red is for work that failed, not for an agent that somebody stopped.
                        const hasError = !isReplaying && !isRetired && failedHandles.has(handle);

                        return (
                          <g
                            key={w.id}
                            data-testid={`swarm-honeycomb-cell-${handle}`}
                            data-worker-state={renderState}
                            className="cursor-pointer"
                            opacity={isRetired ? 0.45 : 1}
                            onMouseEnter={() => setHoveredHandle(handle)}
                            onMouseLeave={() => setHoveredHandle(null)}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectWorker?.(w);
                            }}
                          >
                            <title>
                              @{w.name} ({workerStateWord(renderState)}
                              {model ? ` · ${model}` : ""}{placeOf?.(w) ? ` · ${placeOf(w)}` : ""})
                            </title>
                            {(isSelected || isBeamSource) && (
                              <circle
                                cx={bx + beeSize / 2}
                                cy={by + beeSize / 2}
                                r={beeSize * 0.62}
                                fill="none"
                                className="stroke-accent/70"
                                strokeWidth={1.25}
                              />
                            )}
                            <PixelBeeGlyph
                              palette={palette}
                              isCoordinator={isCoord}
                              x={bx}
                              y={by}
                              size={beeSize}
                              sleeping={renderState === "waiting" || isRetired}
                            />
                            {/* The shared status pinwheel: busy turns; held up by another worker is
                                neutral and still, never an attention colour. */}
                            {hasError ? (
                              <g
                                data-testid={`swarm-honeycomb-dot-error-${handle}`}
                                transform={`translate(${bx + beeSize - 4} ${by - 2})`}
                              >
                                <StatusPinwheel state="failed" decorative svgSize={8} />
                              </g>
                            ) : renderState === "working" || renderState === "blocked" ? (
                              <g transform={`translate(${bx + beeSize - 4} ${by - 2})`}>
                                <StatusPinwheel
                                  state={renderState === "working" ? "working" : "stopped"}
                                  decorative
                                  svgSize={8}
                                />
                              </g>
                            ) : null}
                            {!cell.isHub && names[slot] && (
                              <text
                                x={bx + beeSize / 2}
                                y={by + beeSize + unit}
                                textAnchor="middle"
                                fontSize={unit}
                                className={isSelected ? "fill-foreground" : "fill-muted-foreground"}
                              >
                                {names[slot]}
                              </text>
                            )}
                            {/* Only where a worker stands alone is there room for a second line. */}
                            {!cell.isHub && slotInfo.visible.length === 1 && placeOf?.(w) && (
                              <text x={bx + beeSize / 2} y={by + beeSize + unit * 2.1} textAnchor="middle" fontSize={unit} className="fill-muted-foreground">
                                {shortPlace(placeOf(w)!)}
                              </text>
                            )}
                          </g>
                        );
                      })}
                      {slotInfo.overflow > 0 && slotInfo.overflowPos && (
                        <text
                          data-testid="swarm-honeycomb-overflow"
                          x={slotInfo.overflowPos.x}
                          y={slotInfo.overflowPos.y}
                          textAnchor="middle"
                          fontSize={unit}
                          className="fill-muted-foreground"
                        >
                          +{slotInfo.overflow}
                        </text>
                      )}
                    </>
                  ) : (
                    !cell.isHub && !isReplaying && (
                      <g data-testid="swarm-honeycomb-cell-empty-badge">
                        <text
                          x={cell.x}
                          y={cell.y + 20}
                          textAnchor="middle"
                          fontSize={unit}
                          className="fill-muted-foreground"
                        >
                          Main agent
                        </text>
                      </g>
                    )
                  )}
                </g>
              );
            })}
          </g>

          {/* Live message beam & waiting-on connectors matching bottom legend */}
          <g data-testid="swarm-honeycomb-links" className="pointer-events-none">
            {waitingConnectors.map((conn) => (
              <line
                key={`waiting-${conn.handle}`}
                data-testid={`swarm-honeycomb-waiting-${conn.handle}`}
                x1={conn.from.x}
                y1={conn.from.y}
                x2={conn.to.x}
                y2={conn.to.y}
                className="stroke-warning/80"
                strokeWidth={1.3}
                strokeDasharray="3.5 2.5"
                strokeLinecap="round"
              />
            ))}
            {(() => {
              const activeArcs = latestBeams.filter(
                (b) => beeLayout.centers.has(b.from) && beeLayout.centers.has(b.to),
              );
              if (activeArcs.length === 0) return null;
              return (
                <g data-testid="swarm-honeycomb-beam">
                  {activeArcs.map((beam, idx) => {
                    const a = beeLayout.centers.get(beam.from)!;
                    const b = beeLayout.centers.get(beam.to)!;
                    const mx = (a.x + b.x) / 2;
                    const my = (a.y + b.y) / 2;
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    const dist = Math.hypot(dx, dy) || 1;
                    const curveOffset = Math.min(24, dist * 0.16) * (idx % 2 === 0 ? -1 : 1);
                    const cx = mx + (-dy / dist) * curveOffset;
                    const cy = my + (dx / dist) * curveOffset;
                    return (
                      <g key={`${beam.from}-${beam.to}`}>
                        <path
                          data-testid={`swarm-honeycomb-arc-${beam.from}-${beam.to}`}
                          d={`M ${a.x.toFixed(1)},${a.y.toFixed(1)} Q ${cx.toFixed(1)},${cy.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`}
                          fill="none"
                          className="stroke-accent"
                          strokeWidth={1.4}
                          strokeLinecap="round"
                          markerEnd="url(#swarm-arc-arrow)"
                        />
                      </g>
                    );
                  })}
                </g>
              );
            })()}
          </g>
        </svg>
      </div>

      {/* Selected hex thread detail panel (tasks, members, recent events) */}
      {(() => {
        const selectedCell = selectedCellId ? cells.find((c) => c.id === selectedCellId) : null;
        if (!selectedCell) return null;
        const memberHandles = new Set(selectedCell.workers.map((w) => normalizeHandle(w.name)));
        const ovThread = overview?.threads?.find((th) => th.id === selectedCell.id);
        const cellTasks = ovThread
          ? ovThread.tasks
              .map((id) => overview?.tasks?.find((t) => t.id === id))
              .filter((t): t is NonNullable<typeof t> => Boolean(t))
          : selectedCell.isHub
            ? (overview?.tasks ?? [])
            : [];
        const recentEvents = messages
          .filter((m) => {
            const sender = normalizeHandle(m.sender);
            if (selectedCell.isHub) return true;
            if (memberHandles.has(sender)) return true;
            return getMessageMentions(m).some((h) => memberHandles.has(h));
          })
          .slice(-3)
          .reverse();

        return (
          <section
            data-testid="swarm-honeycomb-detail"
            className="border-t border-hairline px-1 pt-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-semibold text-foreground">{selectedCell.title}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {selectedCell.subtitle}
                </span>
              </div>
              <button
                type="button"
                aria-label="Close thread details"
                onClick={() => setSelectedCellId(null)}
                className="inline-flex h-5 shrink-0 items-center rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                Close
              </button>
            </div>

            {selectedCell.workers.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {selectedCell.workers.map((w) => (
                  <button
                    key={`detail-w-${w.id}`}
                    type="button"
                    onClick={() => onSelectWorker?.(w)}
                    className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/70 px-1.5 py-0.5 text-xs text-foreground transition-colors hover:border-accent/60 hover:bg-well"
                  >
                    <span className="font-mono">@{w.name}</span>
                    <span className="text-muted-foreground">· {workerStateWord(w.state)}{placeOf?.(w) ? ` · ${placeOf(w)}` : ""}</span>
                  </button>
                ))}
              </div>
            )}

            {cellTasks.length > 0 && (
              <ul className="mt-2 space-y-1 border-t border-hairline/70 pt-2">
                {cellTasks.map((t) => (
                  <li key={t.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate text-foreground">{t.title}</span>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 font-medium",
                        t.state === "done"
                          ? "bg-add/15 text-add"
                          : t.state === "failed"
                            ? "bg-destructive/15 text-destructive"
                            : "bg-well text-muted-foreground",
                      )}
                    >
                      {taskStateWord(t.state, questionPending)}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {recentEvents.length > 0 && (
              <div className="mt-2 space-y-1 border-t border-hairline/70 pt-2">
                {recentEvents.map((m) => (
                  <p key={m.seq} className="truncate text-xs text-muted-foreground">
                    <span className="font-mono text-foreground">@{m.sender}</span>{" "}
                    <span>{m.text}</span>
                  </p>
                ))}
              </div>
            )}
          </section>
        );
      })()}

      {/* Quiet bottom legend matching reference */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-0.5 w-3.5 rounded-[6px] bg-add" />
          Tasks done
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-0.5 w-3.5 rounded-[6px] bg-accent" />
          Message just sent
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-0 w-3.5 border-t border-dashed border-warning" />
          Waiting on
        </span>
      </div>
    </div>
  );
}

interface PillNode {
  worker: SwarmWorker;
  handle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isCoordinator: boolean;
  postedWithoutMention: boolean;
}

const MENTION_VIEW_W = 460;
const MENTION_VIEW_H = 260;

function layoutMentionPillNodes(
  workers: readonly SwarmWorker[],
  noMentionSenders: ReadonlySet<string>,
): PillNode[] {
  if (workers.length === 0) return [];
  const cx = MENTION_VIEW_W / 2;
  const cy = MENTION_VIEW_H / 2;
  const rx = 148;
  const ry = 84;

  const coordIdx = workers.findIndex((w) => normalizeHandle(w.name) === "coordinator");
  const ordered =
    coordIdx >= 0
      ? [workers[coordIdx], ...workers.slice(0, coordIdx), ...workers.slice(coordIdx + 1)]
      : [...workers];

  return ordered.map((worker, i) => {
    const handle = normalizeHandle(worker.name);
    const labelLen = Math.min(14, handle.length);
    const width = Math.max(86, 40 + labelLen * 7.8);
    const height = 28;
    if (ordered.length === 1) {
      return {
        worker,
        handle,
        x: cx,
        y: cy,
        width,
        height,
        isCoordinator: handle === "coordinator",
        postedWithoutMention: noMentionSenders.has(handle),
      };
    }
    // Place coordinator at right (angle 0) and others evenly around the ellipse, matching reference
    const angle = (2 * Math.PI * i) / ordered.length;
    return {
      worker,
      handle,
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
      width,
      height,
      isCoordinator: handle === "coordinator",
      postedWithoutMention: noMentionSenders.has(handle),
    };
  });
}

/**
 * Directed `@mention` communication graph with dark pill nodes, curved weighted
 * edges, `@all` broadcast expansion, and quiet bottom legend.
 */
export function SwarmHiveGraph({
  placeOf,
  workers,
  messages,
  selectedWorker = null,
  onSelectWorker,
  hideInactive = false,
  expandAll = true,
  className,
}: SwarmHiveGraphProps) {
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const activeHandle = hoveredHandle ?? (selectedWorker ? normalizeHandle(selectedWorker) : null);

  const visibleWorkers = useMemo(() => {
    if (!hideInactive) return workers;
    const filtered = workers.filter((w) => w.state !== "killed" && w.state !== "stopped");
    return filtered.length > 0 ? filtered : workers;
  }, [workers, hideInactive]);

  const { noMentionSenders, broadcastCount } = useMemo(() => {
    const senders = new Set<string>();
    let bcast = 0;
    for (const msg of messages) {
      const mentions = getMessageMentions(msg);
      if (mentions.length === 0) {
        const s = normalizeHandle(msg.sender);
        if (s) senders.add(s);
      } else if (mentions.includes("all")) {
        bcast += 1;
      }
    }
    return { noMentionSenders: senders, broadcastCount: bcast };
  }, [messages]);

  const nodes = useMemo(
    () => layoutMentionPillNodes(visibleWorkers, noMentionSenders),
    [visibleWorkers, noMentionSenders],
  );
  const nodeByHandle = useMemo(() => {
    const map = new Map<string, PillNode>();
    for (const n of nodes) map.set(n.handle, n);
    return map;
  }, [nodes]);

  const edges = useMemo(
    () => buildMentionGraphEdges(visibleWorkers, messages, expandAll),
    [visibleWorkers, messages, expandAll],
  );
  const edgeKeys = useMemo(() => new Set(edges.map((e) => e.id)), [edges]);
  const maxWeight = useMemo(() => edges.reduce((m, e) => Math.max(m, e.weight), 1), [edges]);

  const [box, mentionBox] = useFit<HTMLDivElement>();
  const unit = Math.min(13.5, labelUnits(mentionBox.width && Math.max(0.85, Math.min(mentionBox.width / MENTION_VIEW_W, mentionBox.height / MENTION_VIEW_H))));

  if (workers.length === 0) {
    return (
      <div
        data-testid="swarm-hive-empty"
        className={cn(
          "flex h-full min-h-48 items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        No agents yet.
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-hive-graph"
      className={cn("flex min-h-0 flex-1 flex-col gap-2", className)}
    >
      <div ref={box} className="relative flex min-h-56 flex-1 items-center overflow-x-auto scrollbar-thin">
        <svg
          role="img"
          aria-label="Who wrote to whom"
          viewBox={`0 0 ${MENTION_VIEW_W} ${MENTION_VIEW_H}`}
          className="m-auto h-full max-h-80 w-full shrink-0 select-none"
          style={{ minWidth: MENTION_VIEW_W * 0.85, minHeight: MENTION_VIEW_H * 0.85 }}
        >
          <defs>
            <marker
              id="swarm-hive-arrow-direct"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-muted-foreground" />
            </marker>
            <marker
              id="swarm-hive-arrow-muted"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="fill-faint" />
            </marker>
          </defs>

          {/* Weighted directed @mention edges */}
          <g data-testid="swarm-hive-edges">
            {edges.map((edge) => {
              const source = nodeByHandle.get(edge.from);
              const target = nodeByHandle.get(edge.to);
              if (!source || !target) return null;

              const dx = target.x - source.x;
              const dy = target.y - source.y;
              const dist = Math.hypot(dx, dy) || 1;
              const ux = dx / dist;
              const uy = dy / dist;

              // Elliptical boundary inset for pill nodes
              const srcInset = Math.hypot(ux * (source.width / 2 + 4), uy * (source.height / 2 + 4));
              const dstInset = Math.hypot(ux * (target.width / 2 + 7), uy * (target.height / 2 + 7));
              const startX = source.x + ux * Math.min(srcInset, dist * 0.38);
              const startY = source.y + uy * Math.min(srcInset, dist * 0.38);
              const endX = target.x - ux * Math.min(dstInset, dist * 0.38);
              const endY = target.y - uy * Math.min(dstInset, dist * 0.38);

              const hasReverse = edgeKeys.has(`${edge.to}->${edge.from}`);
              const curveOffset = hasReverse ? 24 : 10;
              const nx = -uy;
              const ny = ux;
              const midX = (startX + endX) / 2 + nx * curveOffset;
              const midY = (startY + endY) / 2 + ny * curveOffset;

              const labelX = 0.25 * startX + 0.5 * midX + 0.25 * endX;
              const labelY = 0.25 * startY + 0.5 * midY + 0.25 * endY;

              const isBroadcastOnly = edge.directCount === 0 && edge.broadcastCount > 0;
              const isHighlighted =
                !activeHandle || edge.from === activeHandle || edge.to === activeHandle;
              const strokeWidth = 1.1 + (edge.weight / Math.max(maxWeight, 1)) * 1.9;

              return (
                <g
                  key={edge.id}
                  data-testid={`swarm-hive-edge-${edge.from}-${edge.to}`}
                  data-weight={edge.weight}
                  opacity={isHighlighted ? 0.9 : 0.2}
                >
                  <path
                    d={`M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`}
                    fill="none"
                    className={
                      isBroadcastOnly
                        ? "stroke-faint"
                        : activeHandle && (edge.from === activeHandle || edge.to === activeHandle)
                          ? "stroke-foreground/75"
                          : "stroke-muted-foreground/65"
                    }
                    strokeWidth={strokeWidth}
                    strokeDasharray={isBroadcastOnly ? "4 4" : undefined}
                    markerEnd={
                      isBroadcastOnly
                        ? "url(#swarm-hive-arrow-muted)"
                        : "url(#swarm-hive-arrow-direct)"
                    }
                  />
                  <text
                    x={labelX}
                    y={labelY - 3}
                    textAnchor="middle"
                    fontSize={unit}
                    className="fill-muted-foreground tabular-nums"
                  >
                    {edge.weight}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Pill member nodes */}
          <g data-testid="swarm-hive-nodes">
            {nodes.map((node) => {
              const isSelected = activeHandle === node.handle;
              const effectiveModel = getWorkerEffectiveModel(node.worker);
              const palette = getBeePalette(node.worker.name, node.isCoordinator);
              const rx = node.height / 2;

              return (
                <g
                  key={node.worker.id}
                  data-testid={`swarm-hive-node-${node.handle}`}
                  data-worker-state={node.worker.state}
                  transform={`translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredHandle(node.handle)}
                  onMouseLeave={() => setHoveredHandle(null)}
                  onClick={() => onSelectWorker?.(node.worker)}
                >
                  <title>
                    @{node.worker.name} ({workerStateWord(node.worker.state)}
                    {effectiveModel ? ` · ${effectiveModel}` : ""}{placeOf?.(node.worker) ? ` · ${placeOf(node.worker)}` : ""})
                  </title>

                  {/* Outer dashed ring if member posted without mentioning anyone */}
                  {node.postedWithoutMention && (
                    <rect
                      x={-node.width / 2 - 4}
                      y={-node.height / 2 - 4}
                      width={node.width + 8}
                      height={node.height + 8}
                      rx={rx + 4}
                      fill="none"
                      className="stroke-muted-foreground/35"
                      strokeWidth={1}
                      strokeDasharray="2 3"
                    />
                  )}

                  {/* Main pill box */}
                  <rect
                    x={-node.width / 2}
                    y={-node.height / 2}
                    width={node.width}
                    height={node.height}
                    rx={rx}
                    className={cn(
                      "fill-background transition-all",
                      isSelected ? "stroke-foreground" : "stroke-hairline-strong",
                      node.worker.state === "killed" && "opacity-55",
                    )}
                    strokeWidth={isSelected ? 1.5 : 1}
                    strokeDasharray={node.worker.state === "killed" ? "3 2" : undefined}
                  />

                  {/* Pixel bee icon inside left of pill */}
                  <PixelBeeGlyph
                    palette={palette}
                    isCoordinator={node.isCoordinator}
                    x={-node.width / 2 + 7}
                    y={-8}
                    size={16}
                    sleeping={node.worker.state === "waiting"}
                  />

                  {/* Member handle text */}
                  <text
                    x={-node.width / 2 + 27}
                    y={4}
                    fontSize={unit}
                    className={cn(
                      "fill-foreground font-medium",
                      node.worker.state === "killed" && "fill-faint line-through",
                    )}
                  >
                    {shortHandle(node.handle, 12)}
                  </text>
                  {placeOf?.(node.worker) && (
                    <text data-testid={`swarm-hive-place-${node.handle}`} y={node.height / 2 + unit + 3} textAnchor="middle" fontSize={unit} className="fill-muted-foreground">
                      {shortPlace(placeOf(node.worker)!)}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      {/* Quiet bottom legend matching 09_swarm_graph_mentions.png */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="font-mono text-xs leading-none">
            →
          </span>
          @mention, width = count
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block w-3.5 border-t border-dashed border-muted-foreground" />
          via @all
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="inline-block h-2.5 w-3.5 rounded-full border border-dashed border-muted-foreground"
          />
          posted with no mention
        </span>
        {broadcastCount > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <span className="rounded-[6px] bg-well px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
              @all {broadcastCount}
            </span>
            <span>@all posts{expandAll ? "" : ", drawn by Expand @all"}</span>
          </span>
        )}
      </div>
    </div>
  );
}
