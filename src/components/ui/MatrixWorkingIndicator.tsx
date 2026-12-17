import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";

const CELLS = [
  { x: 2.5, y: 2.5, delay: "0ms", staticOpacity: 0.9 },
  { x: 6.75, y: 2.5, delay: "140ms", staticOpacity: 0.45 },
  { x: 11, y: 2.5, delay: "280ms", staticOpacity: 0.75 },
  { x: 2.5, y: 6.75, delay: "420ms", staticOpacity: 0.4 },
  { x: 6.75, y: 6.75, delay: "560ms", staticOpacity: 1 },
  { x: 11, y: 6.75, delay: "700ms", staticOpacity: 0.5 },
  { x: 2.5, y: 11, delay: "840ms", staticOpacity: 0.7 },
  { x: 6.75, y: 11, delay: "980ms", staticOpacity: 0.35 },
  { x: 11, y: 11, delay: "1120ms", staticOpacity: 0.85 },
] as const;

/**
 * Experimental animated 3x3 matrix grid for working sessions (PRO-172).
 * Stands still when the system's Reduce motion preference is active.
 */
export function MatrixWorkingIndicator({
  className,
  label = "Working",
  decorative = false,
  active = true,
  svgSize,
  ...data
}: {
  className?: string;
  label?: string;
  decorative?: boolean;
  active?: boolean;
  /** Numeric user-space size when nested inside another `<svg>` (`width`/`height` attrs). */
  svgSize?: number;
} & { [key: `data-${string}`]: string | undefined }) {
  const animated = active && !useReducedMotion();
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": label };
  return (
    <svg
      {...a11y}
      data-testid="matrix-working-indicator"
      {...data}
      viewBox="0 0 16 16"
      {...(svgSize != null ? { width: svgSize, height: svgSize } : {})}
      className={cn("shrink-0 text-info", svgSize == null && "size-3.5", className)}
      fill="currentColor"
      data-animated={animated || undefined}
      data-motion={animated ? "live" : "still"}
    >
      {CELLS.map((cell, index) => (
        <rect
          key={index}
          x={cell.x}
          y={cell.y}
          width={2.5}
          height={2.5}
          rx={0.6}
          className={animated ? "matrix-cell" : undefined}
          style={animated ? { animationDelay: cell.delay } : { opacity: cell.staticOpacity }}
        />
      ))}
    </svg>
  );
}
