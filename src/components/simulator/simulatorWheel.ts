export interface SimulatorWheelSample {
  deltaX: number;
  deltaY: number;
  deltaMode?: number;
  /** Normalized pointer X on the simulator surface (0..1). */
  anchorX: number;
  /** Normalized pointer Y on the simulator surface (0..1). */
  anchorY: number;
  now?: number;
}

export interface SimulatorWheelSwipe {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  durationMs: number;
}

export interface SimulatorWheelOptions {
  onSwipe: (swipe: SimulatorWheelSwipe) => Promise<void> | void;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
  now?: () => number;
}

/** Flush a short wheel burst after events pause for this long. */
export const WHEEL_FLUSH_DEBOUNCE_MS = 65;
/** Maximum time to collect active wheel deltas before firing a swipe so scrolling feels responsive. */
export const WHEEL_MAX_COLLECT_MS = 115;
/** Required quiet period after a swipe before macOS trackpad momentum is considered finished. */
export const WHEEL_INERTIA_GAP_MS = 150;
/** Minimum ms after firing a swipe before a same-direction acceleration spike can start a new gesture. */
export const WHEEL_REACCEL_MIN_ELAPSED_MS = 180;
/** Magnitude jump ratio over the lowest seen cooldown delta needed to break inertia suppression. */
export const WHEEL_REACCEL_RATIO = 2.2;
/** Minimum single-event pixel magnitude to treat a cooldown jump as a deliberate new flick. */
export const WHEEL_REACCEL_MIN_MAG = 18;
/** Minimum non-decaying per-event magnitude to recognize continuous active two-finger scrolling. */
export const WHEEL_SUSTAINED_MIN_MAG = 6;
/** Window over which continuous non-decaying deltas distinguish active scrolling from macOS inertia. */
export const WHEEL_SUSTAINED_WINDOW_MS = 160;
/** Minimum ratio (recent / earlier) over WHEEL_SUSTAINED_WINDOW_MS to treat scroll as actively sustained (macOS inertia decays to ~0.55-0.70 over 160ms). */
export const WHEEL_SUSTAINED_RATIO = 0.88;

const PIXELS_PER_LINE = 32;
const PIXELS_PER_PAGE = 300;
const PIXELS_PER_SCREEN = 550;
const MIN_SWIPE_TRAVEL = 0.03;
const MAX_SWIPE_TRAVEL = 0.45;
const SAFE_EDGE_MIN = 0.14;
const SAFE_EDGE_MAX = 0.86;
const AXIS_LOCK_RATIO = 1.5;
const REVERSE_THRESHOLD_PX = 4;
const PERP_BREAK_THRESHOLD_PX = 12;

function normalizeDelta(delta: number, mode = 0): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  if (mode === 1) return delta * PIXELS_PER_LINE;
  if (mode === 2) return delta * PIXELS_PER_PAGE;
  return delta;
}

function fitSegment(anchor: number, travel: number): [number, number] {
  let start = Math.max(SAFE_EDGE_MIN, Math.min(SAFE_EDGE_MAX, anchor));
  let end = start + travel;
  if (end < SAFE_EDGE_MIN) {
    const shift = SAFE_EDGE_MIN - end;
    end = SAFE_EDGE_MIN;
    start = Math.min(SAFE_EDGE_MAX, start + shift);
  } else if (end > SAFE_EDGE_MAX) {
    const shift = end - SAFE_EDGE_MAX;
    end = SAFE_EDGE_MAX;
    start = Math.max(SAFE_EDGE_MIN, start - shift);
  }
  return [start, end];
}

function buildSwipe(dx: number, dy: number, anchorX: number, anchorY: number): SimulatorWheelSwipe | null {
  let effX = dx;
  let effY = dy;
  const absX = Math.abs(effX);
  const absY = Math.abs(effY);
  // Lock to a single axis when one clearly dominates so vertical two-finger scrolls
  // don't drift diagonally into horizontal back-swipes or tab switches.
  if (absY >= absX * AXIS_LOCK_RATIO) {
    effX = 0;
  } else if (absX >= absY * AXIS_LOCK_RATIO) {
    effY = 0;
  }

  const magX = Math.max(-MAX_SWIPE_TRAVEL, Math.min(MAX_SWIPE_TRAVEL, -effX / PIXELS_PER_SCREEN));
  const magY = Math.max(-MAX_SWIPE_TRAVEL, Math.min(MAX_SWIPE_TRAVEL, -effY / PIXELS_PER_SCREEN));
  const travel = Math.hypot(magX, magY);
  if (travel < MIN_SWIPE_TRAVEL) return null;

  const [x1, x2] = fitSegment(anchorX, magX);
  const [y1, y2] = fitSegment(anchorY, magY);
  // Faster swipe duration for larger flicks gives iOS/Android natural momentum,
  // while gentle scrolls move more slowly for precision.
  const durationMs = Math.round(230 - Math.min(1, travel / MAX_SWIPE_TRAVEL) * 90);
  return { x1, y1, x2, y2, durationMs };
}

type WheelPhase = "idle" | "collecting" | "cooldown";

/**
 * Translates trackpad two-finger scroll and mouse-wheel events into clean,
 * non-overlapping simulator swipes:
 * - Collects a short active burst into one swipe instead of firing overlapping swipes.
 * - Serializes in-flight swipes so concurrent HID touch events never interleave.
 * - Suppresses macOS trackpad momentum/inertia tail events after a swipe fires
 *   (since iOS/Android already applies its own scroll inertia), while still
 *   reacting immediately to direction reversals or a deliberate new flick.
 */
export class SimulatorWheelController {
  private readonly onSwipe: SimulatorWheelOptions["onSwipe"];
  private readonly setTimer: (fn: () => void, ms: number) => number;
  private readonly clearTimer: (id: number) => void;
  private readonly nowFn: () => number;

  private phase: WheelPhase = "idle";
  private timer: number | null = null;
  private inFlight = false;
  private pendingFlushWhenIdle = false;
  private disposed = false;

  private startedAt = 0;
  private dx = 0;
  private dy = 0;
  private anchorX = 0.5;
  private anchorY = 0.5;
  private lastSampleMag = 0;

  private firedAt = 0;
  private dominantAxis: "x" | "y" = "y";
  private dominantSign = 1;
  private minCooldownMag = Infinity;
  private cooldownSamples: Array<{ t: number; mag: number }> = [];

  constructor(options: SimulatorWheelOptions) {
    this.onSwipe = options.onSwipe;
    this.setTimer = options.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => window.clearTimeout(id));
    this.nowFn = options.now ?? (() => performance.now());
  }

  onWheel(sample: SimulatorWheelSample): void {
    if (this.disposed) return;
    const dx = normalizeDelta(sample.deltaX, sample.deltaMode);
    const dy = normalizeDelta(sample.deltaY, sample.deltaMode);
    const mag = Math.hypot(dx, dy);
    if (mag === 0) return;
    const now = sample.now ?? this.nowFn();

    if (this.phase === "cooldown") {
      if (this.shouldBreakCooldown(dx, dy, mag, now)) {
        this.clearCurrentTimer();
        this.cooldownSamples = [];
        this.startCollecting(dx, dy, mag, sample.anchorX, sample.anchorY, now);
      } else {
        // Absorb decaying same-direction macOS momentum events and keep extending
        // the quiet window until inertia stops.
        this.minCooldownMag = Math.min(this.minCooldownMag, mag);
        this.recordCooldownSample(now, mag);
        this.scheduleCooldownEnd();
      }
      return;
    }

    if (this.phase === "idle") {
      this.startCollecting(dx, dy, mag, sample.anchorX, sample.anchorY, now);
      return;
    }

    // phase === "collecting"
    const domIsY = Math.abs(this.dy) >= Math.abs(this.dx);
    const reversed = domIsY
      ? this.dy !== 0 && dy * Math.sign(this.dy) < -REVERSE_THRESHOLD_PX
      : this.dx !== 0 && dx * Math.sign(this.dx) < -REVERSE_THRESHOLD_PX;
    if (reversed) {
      // User reversed direction before the burst flushed; drop stale momentum and follow the new direction.
      this.clearCurrentTimer();
      this.startCollecting(dx, dy, mag, sample.anchorX, sample.anchorY, now);
      return;
    }

    this.dx += dx;
    this.dy += dy;
    this.lastSampleMag = mag;
    this.scheduleCollectFlush(now);
  }

  dispose(): void {
    this.disposed = true;
    this.clearCurrentTimer();
    this.phase = "idle";
    this.pendingFlushWhenIdle = false;
    this.cooldownSamples = [];
    this.dx = 0;
    this.dy = 0;
  }

  private clearCurrentTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private startCollecting(
    dx: number,
    dy: number,
    mag: number,
    anchorX: number,
    anchorY: number,
    now: number,
  ): void {
    this.phase = "collecting";
    this.startedAt = now;
    this.dx = dx;
    this.dy = dy;
    this.anchorX = anchorX;
    this.anchorY = anchorY;
    this.lastSampleMag = mag;
    this.pendingFlushWhenIdle = false;
    this.scheduleCollectFlush(now);
  }

  private scheduleCollectFlush(now: number): void {
    this.clearCurrentTimer();
    const remaining = Math.max(0, WHEEL_MAX_COLLECT_MS - (now - this.startedAt));
    const delay = Math.min(WHEEL_FLUSH_DEBOUNCE_MS, remaining);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.flushCollected();
    }, delay);
  }

  private scheduleCooldownEnd(): void {
    this.clearCurrentTimer();
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.phase = "idle";
      this.minCooldownMag = Infinity;
      this.cooldownSamples = [];
    }, WHEEL_INERTIA_GAP_MS);
  }

  private recordCooldownSample(now: number, mag: number): void {
    this.cooldownSamples.push({ t: now, mag });
    const cutoff = now - WHEEL_SUSTAINED_WINDOW_MS * 2;
    while (this.cooldownSamples.length > 0 && this.cooldownSamples[0].t < cutoff) {
      this.cooldownSamples.shift();
    }
  }

  private isSustainedActiveScroll(now: number, mag: number): boolean {
    if (mag < WHEEL_SUSTAINED_MIN_MAG) return false;
    if (this.cooldownSamples.length < 4) return false;
    const midpoint = now - WHEEL_SUSTAINED_WINDOW_MS / 2;
    const windowStart = now - WHEEL_SUSTAINED_WINDOW_MS;
    let earlierSum = 0;
    let earlierCount = 0;
    let recentSum = mag;
    let recentCount = 1;
    for (const s of this.cooldownSamples) {
      if (s.t < windowStart) continue;
      if (s.t < midpoint) {
        earlierSum += s.mag;
        earlierCount += 1;
      } else {
        recentSum += s.mag;
        recentCount += 1;
      }
    }
    if (earlierCount < 2 || recentCount < 2) return false;
    const earlierAvg = earlierSum / earlierCount;
    const recentAvg = recentSum / recentCount;
    const prevMag = this.cooldownSamples[this.cooldownSamples.length - 1]?.mag ?? mag;
    return (
      mag >= earlierAvg * WHEEL_SUSTAINED_RATIO &&
      mag >= prevMag * 0.85 &&
      recentAvg >= WHEEL_SUSTAINED_MIN_MAG &&
      recentAvg >= earlierAvg * WHEEL_SUSTAINED_RATIO
    );
  }

  private shouldBreakCooldown(dx: number, dy: number, mag: number, now: number): boolean {
    const domDelta = this.dominantAxis === "y" ? dy : dx;
    const perpDelta = this.dominantAxis === "y" ? dx : dy;

    // 1. Reversing direction on the dominant axis is always a deliberate new gesture.
    if (domDelta * this.dominantSign < -REVERSE_THRESHOLD_PX) {
      return true;
    }

    // 2. Switching to a strong perpendicular scroll (e.g. vertical -> horizontal carousel).
    if (Math.abs(perpDelta) >= PERP_BREAK_THRESHOLD_PX && Math.abs(perpDelta) > Math.abs(domDelta) * AXIS_LOCK_RATIO) {
      return true;
    }

    // 3. Re-accelerating sharply in the same direction after inertia has decayed
    //    (user placed two fingers back down for another flick), OR maintaining steady
    //    non-decaying speed (fingers kept on the trackpad for continuous scrolling).
    if (!this.inFlight && now - this.firedAt >= WHEEL_REACCEL_MIN_ELAPSED_MS) {
      if (mag >= WHEEL_REACCEL_MIN_MAG && mag >= this.minCooldownMag * WHEEL_REACCEL_RATIO) {
        return true;
      }
      if (this.isSustainedActiveScroll(now, mag)) {
        return true;
      }
    }

    return false;
  }

  private flushCollected(): void {
    if (this.disposed || this.phase !== "collecting") return;
    if (this.inFlight) {
      // Wait for the currently executing simulator swipe to finish before dispatching another.
      this.pendingFlushWhenIdle = true;
      return;
    }
    this.pendingFlushWhenIdle = false;

    const dx = this.dx;
    const dy = this.dy;
    const anchorX = this.anchorX;
    const anchorY = this.anchorY;
    const lastMag = this.lastSampleMag;
    this.dx = 0;
    this.dy = 0;

    const swipe = buildSwipe(dx, dy, anchorX, anchorY);
    if (!swipe) {
      this.phase = "idle";
      return;
    }

    this.phase = "cooldown";
    this.firedAt = this.nowFn();
    this.dominantAxis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
    const domVal = this.dominantAxis === "y" ? dy : dx;
    this.dominantSign = domVal >= 0 ? 1 : -1;
    this.minCooldownMag = lastMag > 0 ? lastMag : Math.hypot(dx, dy);
    this.cooldownSamples = [{ t: this.firedAt, mag: this.minCooldownMag }];
    this.scheduleCooldownEnd();

    this.inFlight = true;
    let result: Promise<void> | void;
    try {
      result = this.onSwipe(swipe);
    } catch {
      this.inFlight = false;
      return;
    }

    if (result && typeof result.then === "function") {
      void result.then(
        () => this.finishInFlight(),
        () => this.finishInFlight(),
      );
    } else {
      this.finishInFlight();
    }
  }

  private finishInFlight(): void {
    this.inFlight = false;
    if (this.disposed) return;
    if (this.pendingFlushWhenIdle && this.phase === "collecting") {
      this.pendingFlushWhenIdle = false;
      this.flushCollected();
    }
  }
}
