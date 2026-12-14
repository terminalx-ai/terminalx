/**
 * PRO-643: Home Screen & Lock Screen Widget snapshot builder (iOS WidgetKit /
 * Android Glance) with strict Lock-Screen privacy redaction.
 *
 * Mirrors `Settings -> Notifications -> Lock screen -> Show`:
 * - `"everything"`: session title, project/host origin label, status label, and deep link
 * - `"sessionName"`: session title and generic lane label only (zero host, project, prompt, or tool details)
 * - `"nothing"`: aggregate counts and generic redacted labels only (zero session titles, hosts, projects, or IDs)
 */
import type { LockScreenShow } from "../notifications/model";
import type {
  UnifiedDashboardItem,
  UnifiedDashboardLane,
  UnifiedDashboardModel,
} from "../state/unified-dashboard";

export const WIDGET_SNAPSHOT_VERSION = 1;
export const DEFAULT_MAX_WIDGET_ENTRIES = 4;
/** Safety cap for shared App Group / SharedPreferences widget payload serialization. */
export const MAX_WIDGET_SNAPSHOT_BYTES = 16 * 1024;

export interface WidgetSessionEntry {
  /** Opaque stable slot/key (redacted to slot index when privacy is `"nothing"`). */
  id: string;
  lane: UnifiedDashboardLane;
  /** Primary display title after applying Lock-Screen privacy rules. */
  title: string;
  /** Secondary subtitle (host/project in `"everything"`, generic status in `"sessionName"`, null in `"nothing"`). */
  subtitle: string | null;
  /** Short status badge text. */
  statusLabel: string;
  /** True when waiting on the user for approval or answer. */
  needsYou: boolean;
  /** Deep link to open in TerminalX (`terminalx://...`); generic app root when `"nothing"`. */
  deepLink: string;
  /** Last activity timestamp in epoch ms (0 when unknown or redacted). */
  updatedAtMs: number;
}

export interface WidgetSnapshotCounts {
  needsYou: number;
  working: number;
  inReview: number;
  done: number;
  active: number;
  total: number;
}

export interface WidgetSnapshot {
  version: typeof WIDGET_SNAPSHOT_VERSION;
  generatedAtMs: number;
  privacyMode: LockScreenShow;
  redacted: boolean;
  headline: string;
  subheadline: string;
  counts: WidgetSnapshotCounts;
  entries: WidgetSessionEntry[];
  /** True when the widget is empty because there are no active/recent sessions. */
  empty: boolean;
}

export interface BuildWidgetSnapshotOptions {
  /** Lock-Screen privacy level (`"everything" | "sessionName" | "nothing"`). Defaults to `"sessionName"` (safe default). */
  privacyMode?: LockScreenShow;
  /** Maximum session entries to include in medium/large widgets (clamped to 1..8, default 4). */
  maxEntries?: number;
  /** Include `done` lane entries when fewer than `maxEntries` active items exist (default true). */
  includeDone?: boolean;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
}

const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const MAX_TITLE_CHARS = 64;
const MAX_SUBTITLE_CHARS = 80;
const MAX_STATUS_CHARS = 36;

const LANE_PRIORITY: Record<UnifiedDashboardLane, number> = {
  needs_you: 0,
  working: 1,
  in_review: 2,
  done: 3,
};

function cleanText(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").replace(UNPRINTABLE, "").trim();
  if (!cleaned) return null;
  const chars = [...cleaned];
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function genericLaneStatus(lane: UnifiedDashboardLane): string {
  switch (lane) {
    case "needs_you":
      return "Needs attention";
    case "working":
      return "Working";
    case "in_review":
      return "In review";
    case "done":
      return "Done";
  }
}

function deepLinkForItem(item: UnifiedDashboardItem): string {
  if (item.hostRow) {
    const sessionId = encodeURIComponent(item.hostRow.sessionId);
    const tabId = encodeURIComponent(item.hostRow.tabId);
    return `terminalx://session/${sessionId}?tabId=${tabId}`;
  }
  if (item.cloudItem) {
    const workspaceId = encodeURIComponent(item.cloudItem.workspaceId);
    const orgId = encodeURIComponent(item.cloudItem.orgId);
    return `terminalx://cloud/${workspaceId}?orgId=${orgId}`;
  }
  return "terminalx://sessions";
}

function originSubtitle(item: UnifiedDashboardItem): string | null {
  if (item.origin.kind === "host") {
    const host = cleanText(item.origin.hostName, 36);
    const project = cleanText(item.project, 36);
    if (host && project && host.toLowerCase() !== project.toLowerCase()) {
      return cleanText(`${host} · ${project}`, MAX_SUBTITLE_CHARS);
    }
    return host ?? project;
  }
  const org = cleanText(item.origin.orgName, 36);
  const provider = cleanText(item.origin.providerLabel, 36);
  if (org && provider) return cleanText(`${org} · ${provider}`, MAX_SUBTITLE_CHARS);
  return org ?? provider ?? "Cloud";
}

function buildHeadline(counts: WidgetSnapshotCounts, privacyMode: LockScreenShow): { headline: string; subheadline: string } {
  if (counts.total === 0) {
    return {
      headline: "No active sessions",
      subheadline: "Open TerminalX to start an agent.",
    };
  }
  if (counts.needsYou > 0) {
    const headline =
      counts.needsYou === 1 ? "1 session needs you" : `${counts.needsYou} sessions need you`;
    if (privacyMode === "nothing") {
      return {
        headline,
        subheadline: "Unlock to view session activity.",
      };
    }
    const subheadline =
      counts.working > 0
        ? `${counts.working} working · ${counts.inReview} in review`
        : counts.inReview > 0
          ? `${counts.inReview} in review`
          : "Open TerminalX to respond.";
    return { headline, subheadline };
  }
  if (counts.working > 0) {
    const headline =
      counts.working === 1 ? "1 agent working" : `${counts.working} agents working`;
    const subheadline =
      privacyMode === "nothing"
        ? "Unlock to view session activity."
        : counts.inReview > 0
          ? `${counts.inReview} in review`
          : "Everything running smoothly.";
    return { headline, subheadline };
  }
  if (counts.inReview > 0) {
    const headline =
      counts.inReview === 1 ? "1 session in review" : `${counts.inReview} sessions in review`;
    return {
      headline,
      subheadline: privacyMode === "nothing" ? "Unlock to view session activity." : "Ready for review.",
    };
  }
  return {
    headline: "All caught up",
    subheadline: privacyMode === "nothing" ? "Unlock to view recent activity." : `${counts.done} recent`,
  };
}

function sortItemsForWidget(items: readonly UnifiedDashboardItem[]): UnifiedDashboardItem[] {
  return [...items]
    .filter((item) => !item.archived)
    .sort((left, right) => {
      const laneDiff = LANE_PRIORITY[left.lane] - LANE_PRIORITY[right.lane];
      if (laneDiff !== 0) return laneDiff;
      if (left.urgency !== right.urgency) return left.urgency - right.urgency;
      if (left.time !== right.time) return right.time - left.time;
      return left.key.localeCompare(right.key);
    });
}

function redactEntry(
  item: UnifiedDashboardItem,
  index: number,
  privacyMode: LockScreenShow,
): WidgetSessionEntry {
  const genericStatus = genericLaneStatus(item.lane);

  if (privacyMode === "nothing") {
    return {
      id: `redacted-${index + 1}`,
      lane: item.lane,
      title: item.lane === "needs_you" ? "Agent needs attention" : item.lane === "working" ? "Agent active" : "TerminalX session",
      subtitle: null,
      statusLabel: genericStatus,
      needsYou: item.needsYou,
      deepLink: "terminalx://sessions",
      updatedAtMs: 0,
    };
  }

  const title = cleanText(item.name || item.title, MAX_TITLE_CHARS) ?? "Agent session";

  if (privacyMode === "sessionName") {
    return {
      id: item.key,
      lane: item.lane,
      title,
      subtitle: null,
      statusLabel: genericStatus,
      needsYou: item.needsYou,
      deepLink: deepLinkForItem(item),
      updatedAtMs: item.time > 0 ? item.time : 0,
    };
  }

  // privacyMode === "everything"
  return {
    id: item.key,
    lane: item.lane,
    title,
    subtitle: originSubtitle(item),
    statusLabel: cleanText(item.statusLabel, MAX_STATUS_CHARS) ?? genericStatus,
    needsYou: item.needsYou,
    deepLink: deepLinkForItem(item),
    updatedAtMs: item.time > 0 ? item.time : 0,
  };
}

/**
 * Builds a privacy-redacted WidgetKit / Android Glance snapshot from a
 * `UnifiedDashboardModel` or list of `UnifiedDashboardItem`s.
 */
export function buildWidgetSnapshot(
  source: Pick<UnifiedDashboardModel, "items"> | readonly UnifiedDashboardItem[],
  options: BuildWidgetSnapshotOptions = {},
): WidgetSnapshot {
  const privacyMode: LockScreenShow = options.privacyMode ?? "sessionName";
  const maxEntries = Math.max(1, Math.min(8, Math.floor(options.maxEntries ?? DEFAULT_MAX_WIDGET_ENTRIES)));
  const includeDone = options.includeDone ?? true;
  const generatedAtMs = options.nowMs ?? Date.now();

  const rawItems: readonly UnifiedDashboardItem[] = "items" in source ? source.items : source;
  const sorted = sortItemsForWidget(rawItems);

  const counts: WidgetSnapshotCounts = {
    needsYou: 0,
    working: 0,
    inReview: 0,
    done: 0,
    active: 0,
    total: sorted.length,
  };
  for (const item of sorted) {
    if (item.lane === "needs_you") counts.needsYou += 1;
    else if (item.lane === "working") counts.working += 1;
    else if (item.lane === "in_review") counts.inReview += 1;
    else counts.done += 1;
  }
  counts.active = counts.needsYou + counts.working + counts.inReview;

  const eligible = includeDone ? sorted : sorted.filter((item) => item.lane !== "done");
  const entries = eligible.slice(0, maxEntries).map((item, idx) => redactEntry(item, idx, privacyMode));
  const { headline, subheadline } = buildHeadline(counts, privacyMode);

  return {
    version: WIDGET_SNAPSHOT_VERSION,
    generatedAtMs,
    privacyMode,
    redacted: privacyMode !== "everything",
    headline,
    subheadline,
    counts,
    entries,
    empty: sorted.length === 0,
  };
}

const textEncoder = new TextEncoder();

/**
 * Serializes a `WidgetSnapshot` to JSON guaranteed to fit within `maxBytes`
 * (default 16 KiB) for iOS App Group UserDefaults / Android SharedPreferences.
 * Trims trailing entries if necessary.
 */
export function serializeWidgetSnapshot(
  snapshot: WidgetSnapshot,
  maxBytes: number = MAX_WIDGET_SNAPSHOT_BYTES,
): string {
  const limit = Math.max(512, maxBytes);
  let candidate = snapshot;
  let json = JSON.stringify(candidate);
  while (textEncoder.encode(json).length > limit && candidate.entries.length > 0) {
    candidate = { ...candidate, entries: candidate.entries.slice(0, -1) };
    json = JSON.stringify(candidate);
  }
  return json;
}
