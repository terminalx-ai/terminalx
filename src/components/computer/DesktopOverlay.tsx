import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const COMPUTER_OVERLAY_UPDATE_EVENT = "computer_overlay_update";
export const MAX_OVERLAY_TTL_MS = 60_000;

export interface DisplaySafeAreaInsets {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export type CursorActionKind = "move" | "click" | "doubleClick" | "rightClick" | "drag" | "type" | "scroll";

export interface CursorTrailPoint {
  x: number;
  y: number;
  timestampMs: number;
  action: CursorActionKind;
  ttlMs: number;
}

export type HighlightTone = "info" | "action" | "guide" | "warning" | "destructive";

export interface TargetHighlight {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string | null;
  tone: HighlightTone;
  createdAtMs: number;
  ttlMs: number;
}

export interface SomBadge {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  role?: string | null;
  label?: string | null;
  createdAtMs: number;
  ttlMs: number;
}

export type CalloutAnchor = "auto" | "top" | "bottom" | "left" | "right";

export interface GuideCallout {
  id: string;
  targetX: number;
  targetY: number;
  targetWidth?: number | null;
  targetHeight?: number | null;
  title: string;
  instruction: string;
  stepNumber?: number | null;
  anchor: CalloutAnchor;
  createdAtMs: number;
  ttlMs: number;
}

export interface OverlayFrame {
  seq: number;
  timestampMs: number;
  viewportWidth: number;
  viewportHeight: number;
  safeAreaInsets: DisplaySafeAreaInsets;
  captureExcluded: boolean;
  cursorTrail: CursorTrailPoint[];
  highlights: TargetHighlight[];
  somBadges: SomBadge[];
  callouts: GuideCallout[];
}

export const EMPTY_OVERLAY_FRAME: OverlayFrame = {
  seq: 0,
  timestampMs: 0,
  viewportWidth: 0,
  viewportHeight: 0,
  safeAreaInsets: { top: 0, left: 0, bottom: 0, right: 0 },
  captureExcluded: false,
  cursorTrail: [],
  highlights: [],
  somBadges: [],
  callouts: [],
};

function clampTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 0;
  return Math.min(ttlMs, MAX_OVERLAY_TTL_MS);
}

export function isOverlayItemExpired(createdAtMs: number, ttlMs: number, nowMs: number): boolean {
  const clamped = clampTtl(ttlMs);
  if (clamped === 0) return true;
  return nowMs - createdAtMs >= clamped;
}

export function pruneExpiredOverlayFrame(frame: OverlayFrame, nowMs: number): OverlayFrame {
  return {
    ...frame,
    cursorTrail: frame.cursorTrail.filter((point) => !isOverlayItemExpired(point.timestampMs, point.ttlMs, nowMs)),
    highlights: frame.highlights.filter((item) => !isOverlayItemExpired(item.createdAtMs, item.ttlMs, nowMs)),
    somBadges: frame.somBadges.filter((item) => !isOverlayItemExpired(item.createdAtMs, item.ttlMs, nowMs)),
    callouts: frame.callouts.filter((item) => !isOverlayItemExpired(item.createdAtMs, item.ttlMs, nowMs)),
  };
}

export function nextOverlayExpiryMs(frame: OverlayFrame): number | null {
  let earliest: number | null = null;
  const consider = (createdAtMs: number, ttlMs: number) => {
    const expiry = createdAtMs + clampTtl(ttlMs);
    if (earliest === null || expiry < earliest) earliest = expiry;
  };
  for (const point of frame.cursorTrail) consider(point.timestampMs, point.ttlMs);
  for (const item of frame.highlights) consider(item.createdAtMs, item.ttlMs);
  for (const item of frame.somBadges) consider(item.createdAtMs, item.ttlMs);
  for (const item of frame.callouts) consider(item.createdAtMs, item.ttlMs);
  return earliest;
}

const CALLOUT_WIDTH = 248;
const CALLOUT_HEIGHT = 82;
const CALLOUT_GAP = 26;

export interface ResolvedCalloutGeometry {
  cardX: number;
  cardY: number;
  arrowStartX: number;
  arrowStartY: number;
  targetX: number;
  targetY: number;
}

export function resolveCalloutPosition(
  callout: GuideCallout,
  viewportWidth: number,
  viewportHeight: number,
  safeAreaTop: number,
): ResolvedCalloutGeometry {
  const vw = viewportWidth > 0 ? viewportWidth : 1440;
  const vh = viewportHeight > 0 ? viewportHeight : 900;
  const minTop = Math.max(12, (Number.isFinite(safeAreaTop) && safeAreaTop > 0 ? safeAreaTop : 0) + 12);
  const pad = 12;

  let anchor = callout.anchor;
  if (anchor === "auto") {
    if (callout.targetY - CALLOUT_HEIGHT - CALLOUT_GAP >= minTop) {
      anchor = "top";
    } else if (callout.targetY + CALLOUT_HEIGHT + CALLOUT_GAP <= vh - pad) {
      anchor = "bottom";
    } else if (callout.targetX + CALLOUT_WIDTH + CALLOUT_GAP <= vw - pad) {
      anchor = "right";
    } else {
      anchor = "left";
    }
  }

  let cardX = callout.targetX - CALLOUT_WIDTH / 2;
  let cardY = callout.targetY - CALLOUT_HEIGHT - CALLOUT_GAP;

  if (anchor === "bottom") {
    cardY = callout.targetY + CALLOUT_GAP;
  } else if (anchor === "left") {
    cardX = callout.targetX - CALLOUT_WIDTH - CALLOUT_GAP;
    cardY = callout.targetY - CALLOUT_HEIGHT / 2;
  } else if (anchor === "right") {
    cardX = callout.targetX + CALLOUT_GAP;
    cardY = callout.targetY - CALLOUT_HEIGHT / 2;
  }

  cardX = Math.max(pad, Math.min(cardX, vw - CALLOUT_WIDTH - pad));
  cardY = Math.max(minTop, Math.min(cardY, vh - CALLOUT_HEIGHT - pad));

  const cardCenterY = cardY + CALLOUT_HEIGHT / 2;
  const arrowStartX = Math.max(cardX + 14, Math.min(callout.targetX, cardX + CALLOUT_WIDTH - 14));
  const arrowStartY =
    cardCenterY < callout.targetY ? cardY + CALLOUT_HEIGHT : cardCenterY > callout.targetY ? cardY : cardCenterY;

  return {
    cardX,
    cardY,
    arrowStartX,
    arrowStartY,
    targetX: callout.targetX,
    targetY: callout.targetY,
  };
}

const TONE_STYLES: Record<HighlightTone, { border: string; fill: string; badge: string }> = {
  info: {
    border: "border-sky-400/90",
    fill: "bg-sky-400/12",
    badge: "bg-sky-500 text-zinc-950",
  },
  action: {
    border: "border-blue-400/95",
    fill: "bg-blue-500/14",
    badge: "bg-blue-500 text-white",
  },
  guide: {
    border: "border-emerald-400/95",
    fill: "bg-emerald-400/14",
    badge: "bg-emerald-400 text-zinc-950",
  },
  warning: {
    border: "border-amber-400/95",
    fill: "bg-amber-400/16",
    badge: "bg-amber-400 text-zinc-950",
  },
  destructive: {
    border: "border-rose-500/95",
    fill: "bg-rose-500/16",
    badge: "bg-rose-500 text-white",
  },
};

function isClickAction(action: CursorActionKind): boolean {
  return action === "click" || action === "doubleClick" || action === "rightClick" || action === "drag";
}

function useReduceTransparency(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof document === "undefined") return false;
    return (
      document.documentElement.hasAttribute("data-reduce-transparency") ||
      (window as unknown as { __TERMINALX_REDUCE_TRANSPARENCY__?: boolean }).__TERMINALX_REDUCE_TRANSPARENCY__ === true
    );
  });

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setReduced(document.documentElement.hasAttribute("data-reduce-transparency"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-transparency"] });
    return () => observer.disconnect();
  }, []);

  return reduced;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(media.matches);
    onChange();
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
}

export interface DesktopOverlayProps {
  initialFrame?: OverlayFrame;
  nowProvider?: () => number;
}

export function DesktopOverlay({ initialFrame, nowProvider = Date.now }: DesktopOverlayProps = {}) {
  const [rawFrame, setRawFrame] = useState<OverlayFrame>(() =>
    initialFrame ? pruneExpiredOverlayFrame(initialFrame, nowProvider()) : EMPTY_OVERLAY_FRAME,
  );
  const [nowMs, setNowMs] = useState<number>(() => nowProvider());
  const reduceTransparency = useReduceTransparency();
  const reducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    if (initialFrame) {
      const now = nowProvider();
      setNowMs(now);
      setRawFrame(pruneExpiredOverlayFrame(initialFrame, now));
    }
  }, [initialFrame, nowProvider]);

  useEffect(() => {
    let active = true;
    const applyIncoming = (incoming: OverlayFrame | null | undefined) => {
      if (!active || !incoming) return;
      const now = nowProvider();
      setNowMs(now);
      setRawFrame(pruneExpiredOverlayFrame(incoming, now));
    };

    const unlistenPromise = listen<OverlayFrame>(COMPUTER_OVERLAY_UPDATE_EVENT, (event) => {
      applyIncoming(event.payload);
    }).catch(() => () => {});

    if (!initialFrame) {
      void invoke<OverlayFrame>("computer_overlay_state")
        .then(applyIncoming)
        .catch(() => {});
    }

    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [initialFrame, nowProvider]);

  const activeFrame = useMemo(() => pruneExpiredOverlayFrame(rawFrame, nowMs), [rawFrame, nowMs]);

  useEffect(() => {
    const nextExpiry = nextOverlayExpiryMs(activeFrame);
    if (nextExpiry === null) return;
    const currentNow = nowProvider();
    if (nextExpiry <= currentNow) {
      setNowMs(currentNow);
      setRawFrame((current) => pruneExpiredOverlayFrame(current, currentNow));
      return;
    }
    const delay = nextExpiry - currentNow;
    const timer = window.setTimeout(() => {
      const now = nowProvider();
      setNowMs(now);
      setRawFrame((current) => pruneExpiredOverlayFrame(current, now));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [activeFrame, nowProvider]);

  const viewportWidth =
    activeFrame.viewportWidth > 0 ? activeFrame.viewportWidth : typeof window !== "undefined" ? window.innerWidth : 1440;
  const viewportHeight =
    activeFrame.viewportHeight > 0 ? activeFrame.viewportHeight : typeof window !== "undefined" ? window.innerHeight : 900;
  const safeAreaTop = activeFrame.safeAreaInsets?.top ?? 0;

  const latestCursor = activeFrame.cursorTrail[activeFrame.cursorTrail.length - 1] ?? null;
  const clickRipples = activeFrame.cursorTrail.filter((point) => isClickAction(point.action));

  return (
    <div
      data-testid="desktop-overlay-root"
      data-capture-excluded={String(activeFrame.captureExcluded)}
      data-reduce-transparency={String(reduceTransparency)}
      data-reduced-motion={String(reducedMotion)}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 overflow-hidden select-none"
      style={{ paddingTop: safeAreaTop > 0 ? `${safeAreaTop}px` : undefined }}
    >
      <style>{`
        @keyframes tx-overlay-ripple {
          0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.95; }
          100% { transform: translate(-50%, -50%) scale(2.2); opacity: 0; }
        }
        .tx-overlay-ripple {
          animation: tx-overlay-ripple 720ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        @media (prefers-reduced-motion: reduce) {
          .tx-overlay-ripple {
            animation: none !important;
            transform: translate(-50%, -50%) scale(1) !important;
            opacity: 0.8 !important;
          }
        }
      `}</style>

      {/* Target Bounding-Box Highlights */}
      {activeFrame.highlights.map((item) => {
        const tone = TONE_STYLES[item.tone] ?? TONE_STYLES.info;
        return (
          <div
            key={item.id}
            data-testid={`overlay-highlight-${item.id}`}
            data-tone={item.tone}
            className={`fixed rounded-lg border-2 ${tone.border} ${reduceTransparency ? "bg-transparent" : tone.fill}`}
            style={{
              left: `${item.x}px`,
              top: `${item.y}px`,
              width: `${Math.max(item.width, 4)}px`,
              height: `${Math.max(item.height, 4)}px`,
              boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.45)",
            }}
          >
            {item.label ? (
              <span
                className={`absolute -top-6 left-0 inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none shadow-sm ${tone.badge}`}
              >
                {item.label}
              </span>
            ) : null}
          </div>
        );
      })}

      {/* Set-of-Mark (SoM) Numbered Badges */}
      {activeFrame.somBadges.map((badge) => (
        <div
          key={`som-${badge.index}`}
          data-testid={`overlay-som-badge-${badge.index}`}
          data-som-index={badge.index}
          className="fixed"
          style={{
            left: `${badge.x}px`,
            top: `${badge.y}px`,
            width: `${Math.max(badge.width, 16)}px`,
            height: `${Math.max(badge.height, 16)}px`,
          }}
        >
          <div className="h-full w-full rounded border border-amber-300/80 bg-amber-400/10" />
          <span
            className={`absolute -top-2.5 -left-2.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-zinc-950 px-1 font-mono text-[11px] font-bold leading-none shadow ${
              reduceTransparency ? "bg-amber-400 text-zinc-950" : "bg-amber-400/95 text-zinc-950"
            }`}
            title={badge.label ?? badge.role ?? undefined}
          >
            {badge.index}
          </span>
        </div>
      ))}

      {/* SVG Layer: Cursor Trail + Guide Callout Arrows */}
      <svg
        className="pointer-events-none fixed inset-0 h-full w-full"
        width={viewportWidth}
        height={viewportHeight}
        viewBox={`0 0 ${viewportWidth} ${viewportHeight}`}
      >
        <defs>
          <marker id="tx-guide-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#34d399" />
          </marker>
        </defs>

        {activeFrame.cursorTrail.length > 1 ? (
          <polyline
            data-testid="overlay-cursor-trail"
            fill="none"
            stroke="rgba(56, 189, 248, 0.78)"
            strokeWidth={2.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={activeFrame.cursorTrail.map((pt) => `${pt.x},${pt.y}`).join(" ")}
          />
        ) : null}

        {activeFrame.callouts.map((callout) => {
          const geom = resolveCalloutPosition(callout, viewportWidth, viewportHeight, safeAreaTop);
          return (
            <g key={`arrow-${callout.id}`} data-testid={`overlay-callout-arrow-${callout.id}`}>
              <line
                x1={geom.arrowStartX}
                y1={geom.arrowStartY}
                x2={geom.targetX}
                y2={geom.targetY}
                stroke="#34d399"
                strokeWidth={2.25}
                strokeDasharray="5 3"
                markerEnd="url(#tx-guide-arrow)"
              />
              <circle cx={geom.targetX} cy={geom.targetY} r={5} fill="#34d399" stroke="#09090b" strokeWidth={1.5} />
            </g>
          );
        })}
      </svg>

      {/* Guide / "Show Me" Callout Tooltips */}
      {activeFrame.callouts.map((callout) => {
        const geom = resolveCalloutPosition(callout, viewportWidth, viewportHeight, safeAreaTop);
        return (
          <div
            key={callout.id}
            data-testid={`overlay-callout-${callout.id}`}
            className={`fixed w-[248px] rounded-xl border border-emerald-400/50 px-3 py-2.5 text-zinc-50 shadow-xl ${
              reduceTransparency ? "bg-zinc-950" : "bg-zinc-950/92 backdrop-blur-md"
            }`}
            style={{ left: `${geom.cardX}px`, top: `${geom.cardY}px` }}
          >
            <div className="flex items-center gap-2">
              {callout.stepNumber != null ? (
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-emerald-400 px-1.5 font-mono text-[11px] font-bold text-zinc-950">
                  {callout.stepNumber}
                </span>
              ) : null}
              <span className="truncate text-xs font-semibold tracking-tight text-emerald-300">{callout.title}</span>
            </div>
            <p className="mt-1 text-[11.5px] leading-snug text-zinc-200">{callout.instruction}</p>
          </div>
        );
      })}

      {/* Click Ripples */}
      {clickRipples.map((point, index) => (
        <div
          key={`ripple-${point.timestampMs}-${index}`}
          data-testid="overlay-click-ripple"
          data-action={point.action}
          className={`fixed h-8 w-8 rounded-full border-2 ${
            point.action === "rightClick" ? "border-amber-400" : "border-sky-400"
          } ${reducedMotion ? "" : "tx-overlay-ripple"}`}
          style={{
            left: `${point.x}px`,
            top: `${point.y}px`,
            transform: "translate(-50%, -50%)",
          }}
        />
      ))}

      {/* Agent Pointer Cursor */}
      {latestCursor ? (
        <div
          data-testid="overlay-agent-cursor"
          data-action={latestCursor.action}
          className="fixed"
          style={{
            left: `${latestCursor.x}px`,
            top: `${latestCursor.y}px`,
            transition: reducedMotion ? "none" : "left 70ms linear, top 70ms linear",
          }}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" className="drop-shadow-[0_2px_6px_rgba(0,0,0,0.65)]">
            <path
              d="M4 3L19 12.2L12.3 13.7L9.3 20.5L4 3Z"
              fill="#38bdf8"
              stroke="#09090b"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      ) : null}
    </div>
  );
}
