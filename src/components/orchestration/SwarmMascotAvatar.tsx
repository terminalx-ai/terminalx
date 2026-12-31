import { cn } from "@/lib/cn";
import type { SwarmWorkerState } from "@/lib/swarmBoard";

export interface BeePalette {
  bg: string;
  body: string;
  stripe: string;
  wing: string;
  accent: string;
  tileBgClass: string;
}

export const COORDINATOR_PALETTE: BeePalette = {
  bg: "#231c15",
  body: "#f2b84b",
  stripe: "#2b2117",
  wing: "#f7e3b5",
  accent: "#ffd66b",
  tileBgClass: "bg-warning/15 border-warning/35",
};

export const WORKER_PALETTES: readonly BeePalette[] = [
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

function normalizeBeeHandle(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

function hashHandle(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function getBeePalette(name?: string, isCoordinator = false): BeePalette {
  const handle = name ? normalizeBeeHandle(name) : "";
  if (isCoordinator || handle === "coordinator") return COORDINATOR_PALETTE;
  if (!handle) return WORKER_PALETTES[0];
  return WORKER_PALETTES[hashHandle(handle) % WORKER_PALETTES.length];
}

/** Pure SVG pixel-art bee glyph (16x16 viewBox) suitable for inline HTML and SVG canvases. */
export function PixelBeeGlyph({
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
  const coord = isCoordinator || normalizeBeeHandle(name ?? "") === "coordinator";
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
        "tx-quiet inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg",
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
