/**
 * Swarm Hive Honeycomb Grid & Directed `@mention` Network Graph (PRO-624).
 *
 * Original React/SVG visualizations for the Swarm Graph tab:
 * - `SwarmHoneycombGraph`: clean honeycomb SVG worker grid with centered labels
 *   and live state rings arranged organically around the coordinator cell.
 * - `SwarmHiveGraph`: directed `@mention` traffic network graph with weighted
 *   Bezier edges derived from live board messages.
 * - `SwarmMascotAvatar`: crisp pixel-art bee mascot avatar for swarm roster
 *   cards, headers, and member rows.
 *
 * Uses semantic Onyx theme tokens so both light and dark modes adapt cleanly.
 */
import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import {
  getMessageMentions,
  getWorkerEffectiveModel,
  normalizeHandle,
  type SwarmMessage,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";

export interface SwarmMentionEdge {
  id: string;
  from: string;
  to: string;
  weight: number;
  directCount: number;
  broadcastCount: number;
}

export interface SwarmHiveGraphProps {
  workers: readonly SwarmWorker[];
  messages: readonly SwarmMessage[];
  selectedWorker?: string | null;
  onSelectWorker?: (worker: SwarmWorker) => void;
  className?: string;
}

export interface SwarmHoneycombGraphProps {
  workers: readonly SwarmWorker[];
  messages?: readonly SwarmMessage[];
  selectedWorker?: string | null;
  onSelectWorker?: (worker: SwarmWorker) => void;
  className?: string;
}

const VIEW_WIDTH = 460;
const VIEW_HEIGHT = 286;
const CENTER_X = VIEW_WIDTH / 2;
const CENTER_Y = VIEW_HEIGHT / 2;
const RING_RADIUS = 96;

const STATE_RING_CLASS: Record<SwarmWorkerState, string> = {
  working: "stroke-accent text-accent",
  waiting: "stroke-muted-foreground text-muted-foreground",
  blocked: "stroke-destructive text-destructive",
  done: "stroke-add text-add",
  stopped: "stroke-faint text-faint",
  killed: "stroke-faint/60 text-faint",
};

const STATE_DOT_CLASS: Record<SwarmWorkerState, string> = {
  working: "fill-accent",
  waiting: "fill-muted-foreground",
  blocked: "fill-destructive",
  done: "fill-add",
  stopped: "fill-faint",
  killed: "fill-faint/60",
};

const STATE_LABEL: Record<SwarmWorkerState, string> = {
  working: "working",
  waiting: "waiting",
  blocked: "blocked",
  done: "done",
  stopped: "stopped",
  killed: "killed",
};

const STATE_HEX_FILL_CLASS: Record<SwarmWorkerState, string> = {
  working: "fill-accent/12",
  waiting: "fill-card",
  blocked: "fill-destructive/12",
  done: "fill-add/12",
  stopped: "fill-well",
  killed: "fill-well/60",
};

/**
 * Crisp pixel-art bee mascot avatar used across Swarm Overview, Members, and
 * header identity badges.
 */
export function SwarmMascotAvatar({
  state,
  isCoordinator = false,
  size = 24,
  className,
}: {
  state?: SwarmWorkerState;
  isCoordinator?: boolean;
  size?: number;
  className?: string;
}) {
  const ringTone =
    state === "working"
      ? "border-accent/45 bg-accent/10"
      : state === "blocked"
        ? "border-destructive/45 bg-destructive/10"
        : state === "done"
          ? "border-add/45 bg-add/10"
          : isCoordinator
            ? "border-warning/45 bg-warning/10"
            : "border-hairline bg-well/80";

  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg border shadow-surface",
        ringTone,
        state === "killed" && "opacity-55 grayscale",
        className,
      )}
    >
      <svg
        viewBox="0 0 16 16"
        width={Math.max(12, Math.round(size * 0.68))}
        height={Math.max(12, Math.round(size * 0.68))}
        shapeRendering="crispEdges"
      >
        {/* Wings */}
        <rect x="4" y="2" width="3" height="2" className="fill-foreground/65" />
        <rect x="9" y="2" width="3" height="2" className="fill-foreground/65" />
        <rect x="5" y="4" width="2" height="1" className="fill-foreground/45" />
        <rect x="9" y="4" width="2" height="1" className="fill-foreground/45" />
        {/* Antennae */}
        <rect x="11" y="4" width="1" height="1" className="fill-foreground/80" />
        <rect x="12" y="3" width="1" height="1" className="fill-foreground/80" />
        {/* Body base (amber/gold) */}
        <rect x="3" y="6" width="10" height="6" className="fill-warning" />
        <rect x="4" y="5" width="8" height="1" className="fill-warning" />
        <rect x="4" y="12" width="8" height="1" className="fill-warning" />
        {/* Stripes */}
        <rect x="5" y="5" width="2" height="8" className="fill-background/90" />
        <rect x="9" y="5" width="2" height="8" className="fill-background/90" />
        {/* Stinger & Eye */}
        <rect x="2" y="8" width="1" height="2" className="fill-foreground/75" />
        <rect x="12" y="7" width="1" height="2" className="fill-background" />
        {/* Coordinator crown pixel accent */}
        {isCoordinator && <rect x="7" y="1" width="2" height="1" className="fill-warning" />}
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

interface PositionedNode {
  worker: SwarmWorker;
  handle: string;
  x: number;
  y: number;
  radius: number;
  isCoordinator: boolean;
}

function layoutNodes(workers: readonly SwarmWorker[]): PositionedNode[] {
  if (workers.length === 0) return [];
  const coordinatorIdx = workers.findIndex((w) => normalizeHandle(w.name) === "coordinator");

  if (coordinatorIdx === -1) {
    if (workers.length === 1) {
      const w = workers[0];
      return [{ worker: w, handle: normalizeHandle(w.name), x: CENTER_X, y: CENTER_Y, radius: 22, isCoordinator: false }];
    }
    return workers.map((worker, i) => {
      const angle = (2 * Math.PI * i) / workers.length - Math.PI / 2;
      return {
        worker,
        handle: normalizeHandle(worker.name),
        x: CENTER_X + RING_RADIUS * Math.cos(angle),
        y: CENTER_Y + RING_RADIUS * Math.sin(angle),
        radius: 19,
        isCoordinator: false,
      };
    });
  }

  const coordinator = workers[coordinatorIdx];
  const others = workers.filter((_, idx) => idx !== coordinatorIdx);
  const nodes: PositionedNode[] = [
    {
      worker: coordinator,
      handle: normalizeHandle(coordinator.name),
      x: others.length === 1 ? CENTER_X - 96 : CENTER_X,
      y: CENTER_Y,
      radius: 23,
      isCoordinator: true,
    },
  ];

  if (others.length === 1) {
    const w = others[0];
    nodes.push({
      worker: w,
      handle: normalizeHandle(w.name),
      x: CENTER_X + 96,
      y: CENTER_Y,
      radius: 19,
      isCoordinator: false,
    });
    return nodes;
  }

  others.forEach((worker, idx) => {
    const angle = (2 * Math.PI * idx) / others.length - Math.PI / 2;
    nodes.push({
      worker,
      handle: normalizeHandle(worker.name),
      x: CENTER_X + RING_RADIUS * Math.cos(angle),
      y: CENTER_Y + RING_RADIUS * Math.sin(angle),
      radius: 19,
      isCoordinator: false,
    });
  });

  return nodes;
}

/** Generate spiral axial hex coordinates `(q, r)` starting from the center cell `(0, 0)`. */
function generateHexSpiralCoords(count: number): Array<{ q: number; r: number }> {
  const coords: Array<{ q: number; r: number }> = [{ q: 0, r: 0 }];
  if (count <= 1) return coords.slice(0, count);

  const directions: Array<[number, number]> = [
    [1, 0],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [0, -1],
    [1, -1],
  ];

  let radius = 1;
  while (coords.length < count) {
    let q = -radius;
    let r = radius;
    for (let side = 0; side < 6 && coords.length < count; side++) {
      const [dq, dr] = directions[side];
      for (let step = 0; step < radius && coords.length < count; step++) {
        coords.push({ q, r });
        q += dq;
        r += dr;
      }
    }
    radius += 1;
  }
  return coords;
}

/** Compute vertices for a pointy-top hexagon centered at `(cx, cy)` with circumradius `r`. */
function hexPolygonPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = ((60 * i - 30) * Math.PI) / 180;
    pts.push(`${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function shortHandle(handle: string, maxLen = 13): string {
  return handle.length > maxLen ? `${handle.slice(0, maxLen - 1)}…` : handle;
}

/**
 * Clean honeycomb SVG worker grid with centered labels and live state rings.
 * Coordinator sits at the center cell surrounded by spiral rings of workers.
 */
export function SwarmHoneycombGraph({
  workers,
  messages = [],
  selectedWorker = null,
  onSelectWorker,
  className,
}: SwarmHoneycombGraphProps) {
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const activeHandle = hoveredHandle ?? (selectedWorker ? normalizeHandle(selectedWorker) : null);

  const postCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const msg of messages) {
      const sender = normalizeHandle(msg.sender);
      map.set(sender, (map.get(sender) ?? 0) + 1);
    }
    return map;
  }, [messages]);

  const orderedWorkers = useMemo(() => {
    const coordIdx = workers.findIndex((w) => normalizeHandle(w.name) === "coordinator");
    if (coordIdx <= 0) return workers;
    return [workers[coordIdx], ...workers.slice(0, coordIdx), ...workers.slice(coordIdx + 1)];
  }, [workers]);

  const cells = useMemo(() => {
    const hexRadius = orderedWorkers.length > 7 ? 38 : 48;
    const hexSpacing = hexRadius + 6;
    const spiral = generateHexSpiralCoords(orderedWorkers.length);
    const raw = orderedWorkers.map((worker, idx) => {
      const { q, r } = spiral[idx];
      const x = hexSpacing * Math.sqrt(3) * (q + r / 2);
      const y = hexSpacing * 1.5 * r;
      const handle = normalizeHandle(worker.name);
      return {
        worker,
        handle,
        x,
        y,
        r: hexRadius,
        isCoordinator: handle === "coordinator",
      };
    });

    if (raw.length === 0) {
      return { items: [], viewBox: `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}` };
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const c of raw) {
      minX = Math.min(minX, c.x - c.r - 18);
      maxX = Math.max(maxX, c.x + c.r + 18);
      minY = Math.min(minY, c.y - c.r - 18);
      maxY = Math.max(maxY, c.y + c.r + 18);
    }
    const width = Math.max(VIEW_WIDTH, maxX - minX);
    const height = Math.max(VIEW_HEIGHT, maxY - minY);
    const offsetX = (width - (maxX - minX)) / 2 - minX;
    const offsetY = (height - (maxY - minY)) / 2 - minY;

    return {
      items: raw.map((c) => ({ ...c, x: c.x + offsetX, y: c.y + offsetY })),
      viewBox: `0 0 ${width.toFixed(0)} ${height.toFixed(0)}`,
    };
  }, [orderedWorkers]);

  if (workers.length === 0) {
    return (
      <div
        data-testid="swarm-honeycomb-empty"
        className={cn(
          "flex h-full min-h-48 items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        No swarm members yet.
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-hive-honeycomb"
      className={cn("flex h-full min-h-0 flex-col gap-2.5 p-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-foreground">Hive Honeycomb</div>
        <div className="flex flex-wrap items-center gap-2.5 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-accent" />
            Working
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-muted-foreground" />
            Waiting
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-destructive" />
            Blocked
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-add" />
            Done
          </span>
          <span className="font-mono tabular-nums text-faint">
            {workers.length} {workers.length === 1 ? "cell" : "cells"}
          </span>
        </div>
      </div>

      <div className="relative flex min-h-60 flex-1 items-center justify-center overflow-hidden rounded-xl border border-hairline bg-well/30">
        <svg
          role="img"
          aria-label="Swarm hive honeycomb grid"
          viewBox={cells.viewBox}
          className="h-full max-h-96 w-full select-none"
        >
          <g data-testid="swarm-honeycomb-cells">
            {cells.items.map((cell) => {
              const stateRing = STATE_RING_CLASS[cell.worker.state];
              const stateFill = STATE_HEX_FILL_CLASS[cell.worker.state];
              const stateDot = STATE_DOT_CLASS[cell.worker.state];
              const isSelected = activeHandle === cell.handle;
              const effectiveModel = getWorkerEffectiveModel(cell.worker);
              const posts = postCounts.get(cell.handle) ?? 0;

              return (
                <g
                  key={cell.worker.id}
                  data-testid={`swarm-honeycomb-cell-${cell.handle}`}
                  data-worker-state={cell.worker.state}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredHandle(cell.handle)}
                  onMouseLeave={() => setHoveredHandle(null)}
                  onClick={() => onSelectWorker?.(cell.worker)}
                >
                  <title>
                    @{cell.worker.name} ({cell.worker.state}
                    {effectiveModel ? ` · ${effectiveModel}` : ""}
                    {posts > 0 ? ` · ${posts} posts` : ""})
                  </title>

                  {/* Outer live state ring for active / selected cells */}
                  {(cell.worker.state === "working" || isSelected) && (
                    <polygon
                      points={hexPolygonPoints(cell.x, cell.y, cell.r + 4)}
                      fill="none"
                      className={cn(stateRing, "opacity-45")}
                      strokeWidth={1.25}
                      strokeDasharray={cell.worker.state === "working" ? "4 3" : undefined}
                    />
                  )}

                  {/* Main hexagon cell */}
                  <polygon
                    points={hexPolygonPoints(cell.x, cell.y, cell.r)}
                    className={cn(
                      stateFill,
                      stateRing,
                      "transition-all",
                      cell.worker.state === "killed" && "opacity-55",
                    )}
                    strokeWidth={isSelected ? 2.4 : cell.isCoordinator ? 2 : 1.5}
                    strokeDasharray={cell.worker.state === "killed" ? "3 2" : undefined}
                  />

                  {/* Live status dot near top vertex */}
                  <circle
                    cx={cell.x}
                    cy={cell.y - cell.r * 0.52}
                    r={3.5}
                    className={cn("stroke-background", stateDot)}
                    strokeWidth={1.25}
                  />

                  {/* Centered handle label */}
                  <text
                    x={cell.x}
                    y={cell.y - 1}
                    textAnchor="middle"
                    fontSize={cell.r < 42 ? 9.5 : 10.5}
                    className={cn(
                      "fill-foreground font-mono font-semibold",
                      cell.worker.state === "killed" && "fill-faint line-through",
                    )}
                  >
                    @{shortHandle(cell.handle, cell.r < 42 ? 10 : 12)}
                  </text>

                  {/* State subtitle */}
                  <text
                    x={cell.x}
                    y={cell.y + 13}
                    textAnchor="middle"
                    fontSize={9}
                    className="fill-muted-foreground font-medium"
                  >
                    {STATE_LABEL[cell.worker.state]}
                    {posts > 0 ? ` · ${posts}` : ""}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
    </div>
  );
}

export function SwarmHiveGraph({
  workers,
  messages,
  selectedWorker = null,
  onSelectWorker,
  className,
}: SwarmHiveGraphProps) {
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const activeHandle = hoveredHandle ?? (selectedWorker ? normalizeHandle(selectedWorker) : null);

  const nodes = useMemo(() => layoutNodes(workers), [workers]);
  const nodeByHandle = useMemo(() => {
    const map = new Map<string, PositionedNode>();
    for (const n of nodes) map.set(n.handle, n);
    return map;
  }, [nodes]);

  const edges = useMemo(() => buildMentionGraphEdges(workers, messages), [workers, messages]);
  const edgeKeys = useMemo(() => new Set(edges.map((e) => e.id)), [edges]);
  const maxWeight = useMemo(() => edges.reduce((m, e) => Math.max(m, e.weight), 1), [edges]);

  if (workers.length === 0) {
    return (
      <div
        data-testid="swarm-hive-empty"
        className={cn(
          "flex h-full min-h-48 items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        No swarm members yet.
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-hive-graph"
      className={cn("flex h-full min-h-0 flex-col gap-2.5 p-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-foreground">Mention Traffic Graph</div>
        <div className="flex flex-wrap items-center gap-2.5 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-accent" />
            Working
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-muted-foreground" />
            Waiting
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-destructive" />
            Blocked
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-full bg-add" />
            Done
          </span>
          <span className="font-mono tabular-nums text-faint">
            {edges.length} {edges.length === 1 ? "edge" : "edges"}
          </span>
        </div>
      </div>

      <div className="relative flex min-h-60 flex-1 items-center justify-center overflow-hidden rounded-xl border border-hairline bg-well/30">
        <svg
          role="img"
          aria-label="Swarm hive mention graph"
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          className="h-full max-h-80 w-full select-none"
        >
          <defs>
            <marker
              id="swarm-hive-arrow-direct"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" className="fill-accent" />
            </marker>
            <marker
              id="swarm-hive-arrow-muted"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" className="fill-muted-foreground" />
            </marker>
          </defs>

          {/* Subtle radial guide ring when >= 3 nodes */}
          {nodes.length >= 3 && (
            <circle
              cx={CENTER_X}
              cy={CENTER_Y}
              r={RING_RADIUS}
              fill="none"
              className="stroke-hairline"
              strokeDasharray="3 4"
              strokeWidth={1}
            />
          )}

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

              const startX = source.x + ux * (source.radius + 3);
              const startY = source.y + uy * (source.radius + 3);
              const endX = target.x - ux * (target.radius + 6);
              const endY = target.y - uy * (target.radius + 6);

              const hasReverse = edgeKeys.has(`${edge.to}->${edge.from}`);
              const curveOffset = hasReverse ? 22 : 10;
              const nx = -uy;
              const ny = ux;
              const midX = (startX + endX) / 2 + nx * curveOffset;
              const midY = (startY + endY) / 2 + ny * curveOffset;

              // Quadratic Bezier point at t = 0.5 for weight label
              const labelX = 0.25 * startX + 0.5 * midX + 0.25 * endX;
              const labelY = 0.25 * startY + 0.5 * midY + 0.25 * endY;

              const isBroadcastOnly = edge.directCount === 0 && edge.broadcastCount > 0;
              const isHighlighted =
                !activeHandle || edge.from === activeHandle || edge.to === activeHandle;
              const strokeWidth = 1.2 + (edge.weight / Math.max(maxWeight, 1)) * 2.2;

              return (
                <g
                  key={edge.id}
                  data-testid={`swarm-hive-edge-${edge.from}-${edge.to}`}
                  data-weight={edge.weight}
                  opacity={isHighlighted ? 0.92 : 0.2}
                >
                  <path
                    d={`M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`}
                    fill="none"
                    className={isBroadcastOnly ? "stroke-muted-foreground" : "stroke-accent"}
                    strokeWidth={strokeWidth}
                    strokeDasharray={isBroadcastOnly ? "4 3" : undefined}
                    markerEnd={
                      isBroadcastOnly
                        ? "url(#swarm-hive-arrow-muted)"
                        : "url(#swarm-hive-arrow-direct)"
                    }
                  />
                  <circle
                    cx={labelX}
                    cy={labelY}
                    r={8}
                    className="fill-background stroke-hairline"
                    strokeWidth={1}
                  />
                  <text
                    x={labelX}
                    y={labelY + 3}
                    textAnchor="middle"
                    fontSize={9}
                    className="fill-foreground font-mono font-medium"
                  >
                    {edge.weight}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Roster nodes */}
          <g data-testid="swarm-hive-nodes">
            {nodes.map((node) => {
              const stateRing = STATE_RING_CLASS[node.worker.state];
              const stateDot = STATE_DOT_CLASS[node.worker.state];
              const isSelected = activeHandle === node.handle;
              const effectiveModel = getWorkerEffectiveModel(node.worker);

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
                    @{node.worker.name} ({node.worker.state}
                    {effectiveModel ? ` · ${effectiveModel}` : ""})
                  </title>
                  <circle
                    r={node.radius}
                    className={cn(
                      "fill-background transition-all",
                      stateRing,
                      node.worker.state === "killed" && "opacity-55",
                    )}
                    strokeWidth={isSelected ? 2.8 : node.isCoordinator ? 2.2 : 1.75}
                    strokeDasharray={node.worker.state === "killed" ? "3 2" : undefined}
                  />
                  {/* Live status dot on upper-right rim */}
                  <circle
                    cx={node.radius * 0.68}
                    cy={-node.radius * 0.68}
                    r={4}
                    className={cn("stroke-background", stateDot)}
                    strokeWidth={1.5}
                  />
                  <text
                    y={3.5}
                    textAnchor="middle"
                    fontSize={node.isCoordinator ? 9.5 : 9}
                    className={cn(
                      "fill-foreground font-mono font-semibold",
                      node.worker.state === "killed" && "fill-faint",
                    )}
                  >
                    {node.isCoordinator ? "coord" : shortHandle(node.handle).slice(0, 7)}
                  </text>
                  <text
                    y={node.radius + 13}
                    textAnchor="middle"
                    fontSize={10}
                    className={cn(
                      "fill-foreground font-medium",
                      node.worker.state === "killed" && "fill-faint line-through",
                    )}
                  >
                    @{shortHandle(node.handle)}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>

        {edges.length === 0 && (
          <p className="pointer-events-none absolute bottom-2.5 left-1/2 -translate-x-1/2 rounded-md border border-hairline bg-background/90 px-2.5 py-1 text-2xs text-muted-foreground">
            Post `@mentions` on the Board to populate live traffic edges.
          </p>
        )}
      </div>
    </div>
  );
}
