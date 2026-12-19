/**
 * Shared launch timer formatting (`hh:mm:ss`) and per-stage / total elapsed
 * duration calculations for cloud workspace launches across desktop and mobile.
 */

export interface LaunchTimingSnapshot {
  requestedAt?: number | null;
  bootingAt?: number | null;
  authenticatingAt?: number | null;
  syncingAt?: number | null;
  startingAgentAt?: number | null;
  runningAt?: number | null;
  failedAt?: number | null;
}

export interface LaunchOperationTiming {
  createdAt?: number | null;
  updatedAt?: number | null;
  events?: readonly { code: string; occurredAt: number }[] | null;
}

export interface StageTimerResult {
  /** Per-stage duration in milliseconds, or null when not yet started / timing unavailable. */
  stages: (number | null)[];
  /** Total elapsed launch duration in milliseconds, or null when start time is unknown. */
  totalMs: number | null;
}

/** Formats a duration in milliseconds as `hh:mm:ss` (clamped at `00:00:00`). */
export function formatHms(ms: number): string {
  const totalSeconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function validTime(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function earliestEventAt(events: readonly { code: string; occurredAt: number }[] | null | undefined, code: string): number | null {
  if (!events?.length) return null;
  let earliest: number | null = null;
  for (const event of events) {
    if (event.code !== code || typeof event.occurredAt !== "number" || !Number.isFinite(event.occurredAt)) continue;
    if (earliest === null || event.occurredAt < earliest) earliest = event.occurredAt;
  }
  return earliest;
}

/**
 * Extracts per-stage start timestamps for the 6 task launch phases:
 * [allocating, booting, authenticating-runtime, syncing-repository, starting-agent, running].
 */
export function taskPhaseStarts(
  timings: LaunchTimingSnapshot | null | undefined,
  operation?: LaunchOperationTiming | null,
  observed?: Readonly<Record<number, number>>,
): (number | null)[] {
  const events = operation?.events;
  return [
    validTime(timings?.requestedAt) ?? validTime(operation?.createdAt) ?? validTime(observed?.[0]),
    validTime(timings?.bootingAt) ?? earliestEventAt(events, "runtime-installation-started") ?? validTime(observed?.[1]),
    validTime(timings?.authenticatingAt) ?? earliestEventAt(events, "relay-connection-started") ?? validTime(observed?.[2]),
    validTime(timings?.syncingAt) ?? earliestEventAt(events, "repository-cloning") ?? validTime(observed?.[3]),
    validTime(timings?.startingAgentAt) ?? validTime(observed?.[4]),
    validTime(timings?.runningAt) ?? earliestEventAt(events, "workspace-ready") ?? validTime(observed?.[5]),
  ];
}

/**
 * Extracts per-stage start timestamps for the 6 operation-only launch stages:
 * [queued, preflight, creating-machine, bootstrapping, connecting-relay, ready].
 */
export function operationStageStarts(
  operation: LaunchOperationTiming | null | undefined,
  observed?: Readonly<Record<number, number>>,
): (number | null)[] {
  const events = operation?.events;
  return [
    earliestEventAt(events, "operation-queued") ?? validTime(operation?.createdAt) ?? validTime(observed?.[0]),
    earliestEventAt(events, "provider-preflight-started") ?? validTime(observed?.[1]),
    earliestEventAt(events, "machine-allocation-started") ?? validTime(observed?.[2]),
    earliestEventAt(events, "runtime-installation-started") ?? validTime(observed?.[3]),
    earliestEventAt(events, "relay-connection-started") ?? validTime(observed?.[4]),
    earliestEventAt(events, "workspace-ready") ?? validTime(observed?.[5]),
  ];
}

/**
 * Computes per-stage durations and total elapsed duration in milliseconds.
 *
 * - Completed stages use the delta to the next known stage start (or `finishedAt` / `now`).
 * - The active stage ticks live against `now`.
 * - A failed/canceled stage freezes at `finishedAt`.
 * - The terminal milestone stage (index `stageStarts.length - 1`) is omitted when `status === "finished"`.
 */
export function computeStageTimers({
  stageStarts,
  current,
  status,
  now,
  startedAt,
  finishedAt,
  includeTerminalDuration = false,
}: {
  stageStarts: readonly (number | null)[];
  current: number;
  status: "running" | "failed" | "finished";
  now: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  includeTerminalDuration?: boolean;
}): StageTimerResult {
  const count = stageStarts.length;
  const endClock = status === "running" ? now : (validTime(finishedAt) ?? now);
  const stages: (number | null)[] = new Array<number | null>(count).fill(null);

  for (let index = 0; index < count; index++) {
    if (status !== "finished" && index > current) continue;
    if (status === "finished" && index === count - 1 && !includeTerminalDuration) continue;
    const start = validTime(stageStarts[index]);
    if (start === null) continue;

    if (status === "running" && index === current) {
      stages[index] = Math.max(0, now - start);
      continue;
    }

    if (status === "failed" && index === current) {
      stages[index] = Math.max(0, endClock - start);
      continue;
    }

    // Completed stage: ends when the next observed stage began. While the launch is still running,
    // leave a completed stage's duration unset if no next-stage timestamp is known rather than
    // letting a completed stage keep ticking against `now`.
    let nextStart: number | null = null;
    for (let next = index + 1; next < count; next++) {
      const candidate = validTime(stageStarts[next]);
      if (candidate !== null && candidate >= start) {
        nextStart = candidate;
        break;
      }
    }
    const stageEnd = nextStart ?? (status === "running" ? null : endClock);
    if (stageEnd === null) continue;
    stages[index] = Math.max(0, stageEnd - start);
  }

  let firstStart = validTime(startedAt);
  if (firstStart === null) {
    for (const candidate of stageStarts) {
      const valid = validTime(candidate);
      if (valid !== null) {
        firstStart = valid;
        break;
      }
    }
  }
  const totalMs = firstStart !== null ? Math.max(0, endClock - firstStart) : null;
  return { stages, totalMs };
}
