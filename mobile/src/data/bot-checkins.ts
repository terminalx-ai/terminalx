/**
 * Bot check-in wire parsing and quiet single-line formatting for mobile companion parity.
 *
 * Copy rules (strict):
 * - Single quiet line: `"Checks again in 3 min · up to 2 more times"`
 * - Never repeat the check-in line in multiple places on the same screen.
 * - Never use the word "wake" for a check-in.
 */

export interface BotCheckIn {
  id?: string;
  /** RFC 3339 / ISO timestamp when the bot next checks in. */
  nextAt: string;
  /** Remaining check-ins after the current wait (omitted in UI when 0 or absent). */
  remaining?: number | null;
  /** Optional session ID the check-in belongs to. */
  sessionId?: string | null;
  /** Optional explanatory context from the host. */
  reason?: string | null;
  /** Wire state (`scheduled`, `pending`, `active`, `cancelled`, `completed`). */
  state?: string | null;
}

const INACTIVE_STATES = new Set(["cancelled", "canceled", "completed", "done", "expired", "stopped"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const readString = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
};

const readNumber = (...values: unknown[]): number | null => {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
};

/** Defensively parses a scheduled check-in payload. Returns null for inactive or invalid entries. */
export function readBotCheckIn(value: unknown): BotCheckIn | null {
  if (!isObject(value)) return null;

  const state = readString(value.state, value.status);
  if (state && INACTIVE_STATES.has(state.toLowerCase())) return null;

  const nextAt = readString(
    value.nextAt,
    value.next_at,
    value.at,
    value.scheduledFor,
    value.scheduled_for,
    value.checkAt,
    value.check_at,
  );
  if (!nextAt || !Number.isFinite(Date.parse(nextAt))) return null;

  let remaining = readNumber(
    value.remaining,
    value.remainingCount,
    value.remaining_count,
    value.moreTimes,
    value.more_times,
    value.attemptsLeft,
    value.attempts_left,
  );
  if (remaining === null) {
    const max = readNumber(value.maxChecks, value.max_checks, value.maxAttempts, value.max_attempts);
    const done = readNumber(value.checksDone, value.checks_done, value.attempts, value.count) ?? 0;
    if (max !== null) remaining = Math.max(0, Math.floor(max - done));
  } else {
    remaining = Math.max(0, Math.floor(remaining));
  }

  return {
    ...(readString(value.id, value.checkInId, value.check_in_id)
      ? { id: readString(value.id, value.checkInId, value.check_in_id)! }
      : {}),
    nextAt,
    remaining,
    sessionId: readString(value.sessionId, value.session_id, value.session),
    reason: readString(value.reason, value.note),
    state: state ?? "scheduled",
  };
}

/**
 * Picks at most one soonest active check-in across a bot's home record, chats, and items
 * so the check-in line is rendered once and never duplicated.
 */
export function selectBotCheckIn(sources: {
  checkIn?: BotCheckIn | null;
  chats?: readonly { sessionId?: string; checkIn?: BotCheckIn | null }[];
  items?: readonly { checkBack?: { at?: string; onReport?: boolean; session?: string } | null }[];
}): BotCheckIn | null {
  const candidates: BotCheckIn[] = [];

  if (sources.checkIn) {
    const parsed = readBotCheckIn(sources.checkIn);
    if (parsed) candidates.push(parsed);
  }

  for (const chat of sources.chats ?? []) {
    if (!chat.checkIn) continue;
    const parsed = readBotCheckIn({
      ...chat.checkIn,
      sessionId: chat.checkIn.sessionId ?? chat.sessionId,
    });
    if (parsed) candidates.push(parsed);
  }

  for (const item of sources.items ?? []) {
    if (!item.checkBack?.at) continue;
    const parsed = readBotCheckIn({
      at: item.checkBack.at,
      sessionId: item.checkBack.session ?? null,
    });
    if (parsed) candidates.push(parsed);
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt));
  return candidates[0] ?? null;
}

/**
 * Formats the single quiet check-in status line:
 * e.g. `"Checks again in 3 min · up to 2 more times"`.
 */
export function formatBotCheckInLine(checkIn: BotCheckIn, nowMs = Date.now()): string {
  const targetMs = Date.parse(checkIn.nextAt);
  const diffMs = Number.isFinite(targetMs) ? targetMs - nowMs : 0;

  let whenPart: string;
  if (diffMs <= 30_000) {
    whenPart = "Checks again soon";
  } else {
    const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
    if (totalMinutes < 60) {
      whenPart = `Checks again in ${totalMinutes} min`;
    } else {
      const hours = Math.floor(totalMinutes / 60);
      const mins = totalMinutes % 60;
      whenPart = mins > 0 ? `Checks again in ${hours} hr ${mins} min` : `Checks again in ${hours} hr`;
    }
  }

  const remaining =
    typeof checkIn.remaining === "number" && Number.isFinite(checkIn.remaining)
      ? Math.floor(checkIn.remaining)
      : 0;
  if (remaining === 1) return `${whenPart} · up to 1 more time`;
  if (remaining > 1) return `${whenPart} · up to ${remaining} more times`;
  return whenPart;
}
