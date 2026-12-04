/**
 * Hive `@mention` Traffic Graph (PRO-624).
 *
 * Original React/SVG radial graph visualizing `@coordinator` and workers as
 * state-colored nodes with weighted directed edges derived from live `@mention`
 * traffic on the swarm board. Uses semantic theme tokens so it adapts cleanly
 * across both light and dark themes.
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

const VIEW_WIDTH = 440;
const VIEW_HEIGHT = 276;
const CENTER_X = VIEW_WIDTH / 2;
const CENTER_Y = VIEW_HEIGHT / 2;
const RING_RADIUS = 94;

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

function shortHandle(handle: string): string {
  return handle.length > 13 ? `${handle.slice(0, 12)}…` : handle;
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
          "flex h-full min-h-48 items-center justify-center rounded-lg border border-dashed border-hairline p-6 text-xs text-muted-foreground",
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
      className={cn("flex h-full min-h-0 flex-col gap-2 p-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-foreground">Hive Mention Traffic</div>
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
          <span className="font-mono text-faint">
            {edges.length} {edges.length === 1 ? "edge" : "edges"}
          </span>
        </div>
      </div>

      <div className="relative flex min-h-56 flex-1 items-center justify-center overflow-hidden rounded-lg border border-hairline bg-well/30">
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
