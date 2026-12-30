/**
 * Bot Fixes wire parsing, state labels, and view partitioning for mobile companion parity
 * with Desktop Screens 01 & 07 (`Needs you` single item, `Suggested` rows with plain states
 * `In review` / `Ready to review`, and `Applied` count).
 */
import type { Tone } from "@mobile/ui/page";

export type BotFixState =
  | "needsYou"
  | "inReview"
  | "readyToReview"
  | "applied"
  | "dismissed"
  | (string & {});

export interface BotFix {
  id: string;
  botId?: string | null;
  botName?: string | null;
  bots?: string[];
  title: string;
  summary?: string | null;
  state: BotFixState;
  prUrl?: string | null;
  prNumber?: number | null;
  repo?: string | null;
  project?: string | null;
  occurrences?: number | null;
  minutesLost?: number | null;
  diffPreview?: string | null;
  filesChanged?: string[];
  updatedAt?: string | null;
  itemNumber?: number | null;
}

export interface BotFixesPayload {
  fixes: BotFix[];
  appliedCount?: number;
}

export interface BotFixesViewData {
  /** Single promoted fix waiting on the owner, or null when nothing waits. */
  needsYou: BotFix | null;
  /** Additional needs-you fixes beyond the single promoted item. */
  moreNeedsYou: BotFix[];
  /** Suggested fixes (`In review` / `Ready to review`, or newer active states). */
  suggested: BotFix[];
  /** Total count of applied fixes (omitted in UI when 0). */
  appliedCount: number;
}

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

/** Normalizes known wire fix states across camelCase and snake_case while keeping unknown future states verbatim. */
export function normalizeBotFixState(raw: string): BotFixState {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (key) {
    case "needsyou":
    case "needs_you":
    case "needs_attention":
    case "waiting_for_you":
    case "action_required":
      return "needsYou";
    case "inreview":
    case "in_review":
    case "reviewing":
    case "review":
      return "inReview";
    case "readytoreview":
    case "ready_to_review":
    case "ready":
    case "suggested":
    case "open":
      return "readyToReview";
    case "applied":
    case "merged":
    case "done":
    case "completed":
      return "applied";
    case "dismissed":
    case "dropped":
    case "rejected":
    case "closed":
      return "dismissed";
    default:
      return raw.trim();
  }
}

/** Maps a fix state to its plain StateWord label and semantic tone (docs/DESIGN.md). */
export function botFixStateDisplay(state: BotFixState): { label: string; tone: Tone } {
  const normalized = normalizeBotFixState(state);
  switch (normalized) {
    case "needsYou":
      return { label: "Needs you", tone: "attention" };
    case "inReview":
      return { label: "In review", tone: "neutral" };
    case "readyToReview":
      return { label: "Ready to review", tone: "attention" };
    case "applied":
      return { label: "Applied", tone: "done" };
    case "dismissed":
      return { label: "Dismissed", tone: "neutral" };
    default:
      return { label: normalized || state, tone: "neutral" };
  }
}

/** Defensively parses a single bot fix record from host JSON. Returns null for malformed entries. */
export function readBotFix(value: unknown): BotFix | null {
  if (!isObject(value)) return null;
  const title = readString(value.title);
  if (!title) return null;

  const rawId =
    readString(value.id, value.fixId, value.fix_id) ??
    (readNumber(value.number, value.itemNumber, value.item_number) !== null
      ? String(readNumber(value.number, value.itemNumber, value.item_number))
      : null);
  if (!rawId) return null;

  const rawState = readString(value.state, value.status) ?? "readyToReview";
  const prObj = isObject(value.pr) ? value.pr : isObject(value.pullRequest) ? value.pullRequest : null;
  const prUrl = readString(
    value.prUrl,
    value.pr_url,
    value.pullRequestUrl,
    value.pull_request_url,
    prObj?.url,
  );
  const prNumber = readNumber(
    value.prNumber,
    value.pr_number,
    value.pullRequestNumber,
    value.pull_request_number,
    prObj?.number,
  );

  const bots = Array.isArray(value.bots)
    ? value.bots.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const filesChanged = Array.isArray(value.filesChanged ?? value.files_changed)
    ? ((value.filesChanged ?? value.files_changed) as unknown[])
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  const project = readString(value.project);

  return {
    id: rawId,
    botId: readString(value.botId, value.bot_id),
    botName: readString(value.botName, value.bot_name, bots[0]),
    ...(bots.length > 0 ? { bots } : {}),
    title,
    summary: readString(value.summary, value.why, value.note, value.detail),
    state: normalizeBotFixState(rawState),
    prUrl,
    prNumber,
    repo: readString(value.repo, value.repository, project),
    project,
    occurrences: readNumber(value.occurrences),
    minutesLost: readNumber(value.minutesLost, value.minutes_lost),
    diffPreview: readString(value.diffPreview, value.diff_preview),
    ...(filesChanged.length > 0 ? { filesChanged } : {}),
    updatedAt: readString(
      value.updatedAt,
      value.updated_at,
      value.modified,
      value.createdAt,
      value.created_at,
      value.created,
    ),
    itemNumber: readNumber(value.itemNumber, value.item_number, value.number),
  };
}

/** Reads either a raw array of fixes or a structured payload containing `fixes` and an optional `appliedCount`. */
export function readBotFixesPayload(value: unknown): BotFixesPayload {
  if (Array.isArray(value)) {
    return { fixes: value.map(readBotFix).filter((entry): entry is BotFix => entry !== null) };
  }
  if (!isObject(value)) return { fixes: [] };
  const rawList = Array.isArray(value.fixes)
    ? value.fixes
    : Array.isArray(value.items)
      ? value.items
      : [];
  const fixes = rawList.map(readBotFix).filter((entry): entry is BotFix => entry !== null);
  const appliedCount = readNumber(
    value.appliedCount,
    value.applied_count,
    value.applied,
    value.appliedFixesCount,
    value.applied_fixes_count,
  );
  return {
    fixes,
    ...(appliedCount !== null && appliedCount >= 0 ? { appliedCount: Math.floor(appliedCount) } : {}),
  };
}

/** Partitions fixes into one promoted `Needs you` item, `Suggested` rows, and an `Applied` count. */
export function partitionBotFixes(
  fixes: readonly BotFix[],
  explicitAppliedCount?: number,
): BotFixesViewData {
  const needsYouList: BotFix[] = [];
  const suggested: BotFix[] = [];
  let countedApplied = 0;

  for (const fix of fixes) {
    const state = normalizeBotFixState(fix.state);
    if (state === "dismissed") continue;
    if (state === "applied") {
      countedApplied += 1;
      continue;
    }
    if (state === "needsYou") {
      needsYouList.push({ ...fix, state });
      continue;
    }
    suggested.push({ ...fix, state });
  }

  const [needsYou = null, ...moreNeedsYou] = needsYouList;
  const appliedCount =
    typeof explicitAppliedCount === "number" && Number.isFinite(explicitAppliedCount) && explicitAppliedCount >= 0
      ? Math.max(Math.floor(explicitAppliedCount), countedApplied)
      : countedApplied;

  return {
    needsYou,
    moreNeedsYou,
    suggested,
    appliedCount,
  };
}
