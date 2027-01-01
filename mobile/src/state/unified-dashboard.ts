import { normalizeManualStatus, type ManualStatus } from "@terminalx/portable/manualStatus";
import { pipelineGroup } from "@terminalx/portable/pipelineSummary";
import { sessionStatus, type SessionStatusInput, type StatusDescription } from "@terminalx/portable/sessionStatus";
import type { CloudWorkspace, CloudWorkspaceItem } from "../cloud/api";
import { deleteState } from "../cloud/launch";
import { workspaceTitle, type CatalogSnapshot } from "../cloud/catalog";
import { tabAsks } from "../data/goes-on";
import type { SessionSummary } from "../data/host-api";
import { chatRows, QUICK_CHATS, type ChatRow, type RowMark, type RowStatus } from "../data/session-list";
import { hostDisplayName } from "../store/host-name";
import type { StoredHost } from "../store/hosts";
import type { ConnectionStage } from "../transport/connection";
import type { HostPoolSnapshot, PooledHostSnapshot } from "../transport/host-pool";
import { iconFor, type MachineIcon } from "./machines";

/**
 * Unified Agent Dashboard lanes matching TerminalX desktop & mobile Superdesign `37.01`:
 * - `needs_you`: agent approval/question/plan review, setup failure, merge conflict, or cloud pending approval
 * - `working`: agent actively running/setting up/background task, or cloud workspace running active turns/starting
 * - `in_review`: open/draft PR, checks running/failing, ready to merge, in merge queue, or manual `in_review`
 * - `done`: completed/idle/merged/uncommitted/not-started session or idle/stopped cloud workspace
 */
export type UnifiedDashboardLane = "needs_you" | "working" | "in_review" | "done";

export const UNIFIED_LANES: readonly { id: UnifiedDashboardLane; label: string; shortLabel: string }[] = [
  { id: "needs_you", label: "Needs you", shortLabel: "Needs you" },
  { id: "working", label: "Working", shortLabel: "Working" },
  { id: "in_review", label: "In review", shortLabel: "In review" },
  { id: "done", label: "Done", shortLabel: "Done" },
];

export type UnifiedGroupBy = "status" | "machine";

export type UnifiedOrigin =
  | {
      kind: "host";
      hostId: string;
      hostName: string;
      machineIcon: MachineIcon;
      isForeground: boolean;
      connectionStage: ConnectionStage;
      platform: string | null;
      headless: boolean;
    }
  | {
      kind: "cloud";
      orgId: string;
      orgName: string;
      workspaceId: string;
      provider: string;
      providerLabel: string;
      cloudState: string;
      /** True when the workspace compute is currently stopped/suspended/archived. */
      isStopped: boolean;
      /**
       * True when opening interactive controls or terminal requires explicit user
       * wake confirmation. Unified dashboard NEVER passively wakes stopped workspaces.
       */
      requiresWakeConfirmation: boolean;
    };

export interface UnifiedDashboardItem {
  /** Globally unique stable key across all machines and cloud organizations. */
  key: string;
  /** Which of the 4 Agent Dashboard lanes this item belongs to. */
  lane: UnifiedDashboardLane;
  /** Urgency score within a lane (lower sorts first before recency). */
  urgency: number;
  title: string;
  /** Primary display name (branch name when non-placeholder, else title). */
  name: string;
  branch: string | null;
  project: string;
  origin: UnifiedOrigin;
  /** Human-readable status text (e.g. "Needs approval", "Working", "Checks failing · PR #42", "Stopped"). */
  statusLabel: string;
  /** Status visual mark consistent with `SessionListRow`. */
  mark: RowMark;
  /** True when waiting on the user. */
  needsYou: boolean;
  /** Last activity timestamp in ms (0 when unknown). */
  time: number;
  /** True when the item is archived. */
  archived: boolean;
  /** Linked issue ref if present (e.g. "PRO-637" or "#42"). */
  issueRef: string | null;
  /** Linked PR number if known from branch status. */
  prNumber: number | null;
  /** Underlying host session row when `origin.kind === "host"`. */
  hostRow?: {
    hostId: string;
    sessionId: string;
    tabId: string;
    row: ChatRow;
    status: RowStatus;
    manualStatus: ManualStatus | null;
  };
  /** Underlying cloud workspace item when `origin.kind === "cloud"`. */
  cloudItem?: {
    orgId: string;
    workspaceId: string;
    item: CloudWorkspaceItem;
  };
}

export interface UnifiedDashboardSection {
  key: string;
  title: string;
  subtitle?: string;
  lane?: UnifiedDashboardLane;
  originKind?: "host" | "cloud";
  hostId?: string;
  orgId?: string;
  connectionStage?: ConnectionStage;
  data: UnifiedDashboardItem[];
}

export interface UnifiedHostBanner {
  hostId: string;
  hostName: string;
  stage: ConnectionStage;
  isForeground: boolean;
  error: string | null;
  sessionCount: number;
}

export type UnifiedLaneCounts = Record<UnifiedDashboardLane, number> & { total: number };

export interface HostSessionsInput {
  hostId: string;
  hostName: string;
  machineIcon?: MachineIcon;
  isForeground?: boolean;
  stage: ConnectionStage;
  platform?: string | null;
  headless?: boolean;
  sessions: readonly SessionSummary[];
  error?: string | null;
}

export interface UnifiedDashboardOptions {
  groupBy?: UnifiedGroupBy;
  query?: string;
  /** Filter to specific lanes (empty/undefined means all 4 lanes). */
  lanes?: readonly UnifiedDashboardLane[];
  /** Filter by origin: `"all"`, `"hosts"`, `"cloud"`, `"host:<id>"`, or `"cloud:<orgId>"`. */
  originFilter?: string;
  /** Include archived host sessions or archived cloud workspaces (default false). */
  includeArchived?: boolean;
  /** Include empty status lanes when `groupBy === "status"` (default false). */
  includeEmptyLanes?: boolean;
}

export interface UnifiedDashboardModel {
  items: UnifiedDashboardItem[];
  sections: UnifiedDashboardSection[];
  counts: UnifiedLaneCounts;
  /** Offline, connecting, unreachable, or held-on-Mac host banners for UI feedback. */
  hostBanners: UnifiedHostBanner[];
  /** True if any stopped cloud workspaces are included (always without auto-waking). */
  hasStoppedCloudWorkspaces: boolean;
}

/** Status IDs from `sessionStatusRules.json` that demand immediate user attention. */
const NEEDS_YOU_STATUS_IDS = new Set([
  "needs_permission",
  "needs_answer",
  "review_plan",
  "setup_failed",
  "needs_attention",
  "merge_conflict",
]);

/** Status IDs from `sessionStatusRules.json` that represent active agent execution. */
const WORKING_STATUS_IDS = new Set([
  "working",
  "going_on",
  "setting_up",
  "stopping",
  "background",
]);

/** Status IDs from `sessionStatusRules.json` that represent an open PR / review cycle. */
const IN_REVIEW_STATUS_IDS = new Set([
  "checks_failing",
  "in_merge_queue",
  "draft",
  "checks_running",
  "ready_to_merge",
  "open_pr",
]);

/** Cloud workspace states considered stopped/dormant (must never be passively woken). */
const CLOUD_STOPPED_STATES = new Set([
  "stopped",
  "suspended",
  "paused",
  "archived",
  "sleeping",
  "hibernated",
]);

/** Cloud workspace states considered actively transitioning up. */
const CLOUD_STARTING_STATES = new Set([
  "starting",
  "provisioning",
  "resuming",
  "creating",
  "booting",
  "waking",
]);

/**
 * Pure predicate: whether a Cloud workspace's state is stopped/dormant.
 * Unified dashboard NEVER calls wake/resume/session on stopped workspaces.
 */
export function isCloudWorkspaceStopped(state: string | null | undefined): boolean {
  if (!state) return true;
  return CLOUD_STOPPED_STATES.has(state.toLowerCase());
}

/**
 * Safely read a `CloudCatalog`'s latest snapshot without ever calling
 * `session()`, `resume()`, `wake()`, or triggering compute start.
 */
export function readCloudCatalogSnapshotSafely(
  catalog: { getSnapshot(): CatalogSnapshot } | null | undefined,
): CatalogSnapshot | null {
  return catalog ? catalog.getSnapshot() : null;
}

/**
 * Classify a paired host session into one of the 4 desktop Agent Dashboard lanes.
 */
export function classifyHostSessionLane(
  session: SessionSummary,
  precomputedStatus?: StatusDescription,
): { lane: UnifiedDashboardLane; urgency: number; status: StatusDescription } {
  const input: SessionStatusInput = session.rowStatus ?? session;
  const status = precomputedStatus ?? sessionStatus(input);
  const manual = session.manualStatus != null ? normalizeManualStatus(session.manualStatus) : null;

  // A failed turn is told on the card; the lane stays the one its branch and workspace put it in, never "Done" for it.
  if (status.id === "turn_failed") {
    const rest = sessionStatus({ ...input, tabs: input.tabs.map((tab) => ({ status: tab.status })) });
    return { ...classifyHostSessionLane(session, rest), status };
  }

  // As the desktop's board (`sessionColumn`): an agent that waits comes first, then active work, then what the session's pipeline is at.
  const pipeline = session.pipeline ? pipelineGroup(session.pipeline) : null;
  const asks = (session.tabs ?? []).map((tab) => tabAsks(tab));
  const activeTurn = asks.includes("working") && !asks.includes("needs");
  if (pipeline && !(NEEDS_YOU_STATUS_IDS.has(status.id) && status.id !== "merge_conflict") && !(pipeline === "needs" && activeTurn)) {
    return pipeline === "needs"
      ? { lane: "needs_you", urgency: session.pipeline?.state === "readyToMerge" ? 2 : 1, status }
      : { lane: "working", urgency: 0, status };
  }

  if (NEEDS_YOU_STATUS_IDS.has(status.id)) {
    const urgency =
      status.id === "needs_permission" || status.id === "needs_answer" || status.id === "review_plan"
        ? 0
        : status.id === "merge_conflict" || status.id === "setup_failed"
          ? 1
          : 2;
    return { lane: "needs_you", urgency, status };
  }

  if (WORKING_STATUS_IDS.has(status.id)) {
    return { lane: "working", urgency: status.id === "working" ? 0 : 1, status };
  }

  if (IN_REVIEW_STATUS_IDS.has(status.id) || manual === "in_review") {
    const urgency =
      status.id === "checks_failing"
        ? 0
        : status.id === "ready_to_merge" || status.id === "in_merge_queue"
          ? 1
          : status.id === "open_pr" || status.id === "checks_running"
            ? 2
            : 3;
    return { lane: "in_review", urgency, status };
  }

  return { lane: "done", urgency: status.id === "merged" ? 0 : 1, status };
}

/**
 * Classify a Cloud workspace snapshot item into one of the 4 Agent Dashboard lanes
 * purely from list metadata — NEVER wakes or attaches to stopped compute.
 */
export function classifyCloudWorkspaceLane(item: CloudWorkspaceItem): {
  lane: UnifiedDashboardLane;
  urgency: number;
  statusLabel: string;
  mark: RowMark;
  needsYou: boolean;
  isStopped: boolean;
} {
  const ws: CloudWorkspace = item.workspace;
  const state = (ws.state || "stopped").toLowerCase();
  if (deleteState(ws, item.latestOperation) === "deleting") {
    return {
      lane: "working",
      urgency: 1,
      statusLabel: "Deleting…",
      mark: "working",
      needsYou: false,
      isStopped: false,
    };
  }
  const stopped = isCloudWorkspaceStopped(state);
  const activity = ws.runtimeActivity;
  const freshActivity = activity && !activity.stale ? activity : null;

  // 1. Needs you: live pending approvals, failed launch, or missing machine at provider.
  if (!stopped && freshActivity && (freshActivity.pendingApprovals ?? 0) > 0) {
    const count = freshActivity.pendingApprovals ?? 1;
    return {
      lane: "needs_you",
      urgency: 0,
      statusLabel: count === 1 ? "Needs approval" : `${count} approvals needed`,
      mark: "approval",
      needsYou: true,
      isStopped: false,
    };
  }
  if (ws.launch?.state === "failed" || item.latestOperation?.state === "failed") {
    return {
      lane: "needs_you",
      urgency: 1,
      statusLabel: "Needs attention",
      mark: "failed",
      needsYou: true,
      isStopped: stopped,
    };
  }
  if (ws.machineMissingAt) {
    return {
      lane: "needs_you",
      urgency: 2,
      statusLabel: "Machine unavailable",
      mark: "failed",
      needsYou: true,
      isStopped: true,
    };
  }

  // 2. Working: running with active turns, or actively starting/provisioning.
  if (state === "running" && freshActivity && (freshActivity.activeTurns ?? 0) > 0) {
    return {
      lane: "working",
      urgency: 0,
      statusLabel: "Working",
      mark: "working",
      needsYou: false,
      isStopped: false,
    };
  }
  if (CLOUD_STARTING_STATES.has(state)) {
    return {
      lane: "working",
      urgency: 1,
      statusLabel: state === "resuming" || state === "waking" ? "Waking…" : "Starting…",
      mark: "working",
      needsYou: false,
      isStopped: false,
    };
  }

  // 3. Done / idle: running idle or stopped/suspended cloud workspace.
  if (state === "running") {
    return {
      lane: "done",
      urgency: 0,
      statusLabel: "Running · Idle",
      mark: "idle",
      needsYou: false,
      isStopped: false,
    };
  }

  return {
    lane: "done",
    urgency: 2,
    statusLabel: state === "suspended" ? "Suspended" : "Stopped",
    mark: "idle",
    needsYou: false,
    isStopped: true,
  };
}

function hostItemFromRow(source: HostSessionsInput, row: ChatRow): UnifiedDashboardItem {
  const { lane, urgency, status } = classifyHostSessionLane(row.session, row.status.status);
  const formattedStatus = row.status;
  const project = row.session.kind === "quick" || row.session.project === QUICK_CHATS
    ? QUICK_CHATS
    : row.session.project || "Other";

  return {
    key: `host:${source.hostId}:${row.session.id}`,
    lane,
    urgency,
    title: row.title,
    name: row.name,
    branch: row.branch,
    project,
    origin: {
      kind: "host",
      hostId: source.hostId,
      hostName: source.hostName,
      machineIcon: source.machineIcon ?? iconFor(source.hostName, null, {
        headless: source.headless,
        platform: source.platform ?? undefined,
      }),
      isForeground: source.isForeground === true,
      connectionStage: source.stage,
      platform: source.platform ?? null,
      headless: source.headless === true,
    },
    statusLabel: formattedStatus.words,
    mark: formattedStatus.mark,
    needsYou: lane === "needs_you",
    time: row.time,
    archived: row.archived,
    issueRef: row.session.issueRef ?? null,
    prNumber: status.pr ?? row.session.pipeline?.pr?.number ?? null,
    hostRow: {
      hostId: source.hostId,
      sessionId: row.session.id,
      tabId: row.tabId,
      row,
      status: formattedStatus,
      manualStatus: row.manualStatus,
    },
  };
}

function cloudItemFromCatalog(
  orgId: string,
  orgName: string,
  item: CloudWorkspaceItem,
  snapshot: Pick<CatalogSnapshot, "titles">,
): UnifiedDashboardItem {
  const ws = item.workspace;
  const classification = classifyCloudWorkspaceLane(item);
  const title = workspaceTitle(snapshot, ws);
  const primaryRepo = ws.repositories?.find((repo) => repo.primary) ?? ws.repositories?.[0];
  const project = primaryRepo?.fullName || primaryRepo?.identity || orgName;
  const branch = ws.launch?.workBranch ?? null;
  const providerLabel = ws.providerDescriptor?.label || ws.provider || "Cloud";

  return {
    key: `cloud:${orgId}:${ws.id}`,
    lane: classification.lane,
    urgency: classification.urgency,
    title,
    name: branch || title,
    branch,
    project,
    origin: {
      kind: "cloud",
      orgId,
      orgName,
      workspaceId: ws.id,
      provider: ws.provider,
      providerLabel,
      cloudState: ws.state,
      isStopped: classification.isStopped,
      requiresWakeConfirmation: classification.isStopped,
    },
    statusLabel: classification.statusLabel,
    mark: classification.mark,
    needsYou: classification.needsYou,
    time: typeof ws.lastActivityAt === "number" && Number.isFinite(ws.lastActivityAt) ? ws.lastActivityAt : 0,
    archived: Boolean(ws.archivedAt),
    issueRef: null,
    prNumber: null,
    cloudItem: {
      orgId,
      workspaceId: ws.id,
      item,
    },
  };
}

function matchesUnifiedQuery(item: UnifiedDashboardItem, words: readonly string[]): boolean {
  if (!words.length) return true;
  const originText = item.origin.kind === "host"
    ? item.origin.hostName
    : `${item.origin.orgName} ${item.origin.providerLabel} cloud`;
  const haystack = [
    item.title,
    item.name,
    item.branch ?? "",
    item.project,
    item.issueRef ?? "",
    item.statusLabel,
    originText,
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

function matchesOriginFilter(item: UnifiedDashboardItem, originFilter: string | undefined): boolean {
  if (!originFilter || originFilter === "all") return true;
  if (originFilter === "hosts") return item.origin.kind === "host";
  if (originFilter === "cloud") return item.origin.kind === "cloud";
  if (originFilter.startsWith("host:")) {
    return item.origin.kind === "host" && item.origin.hostId === originFilter.slice("host:".length);
  }
  if (originFilter.startsWith("cloud:")) {
    return item.origin.kind === "cloud" && item.origin.orgId === originFilter.slice("cloud:".length);
  }
  return true;
}

function compareUnifiedItems(left: UnifiedDashboardItem, right: UnifiedDashboardItem): number {
  const laneOrder: Record<UnifiedDashboardLane, number> = {
    needs_you: 0,
    working: 1,
    in_review: 2,
    done: 3,
  };
  if (left.lane !== right.lane) return laneOrder[left.lane] - laneOrder[right.lane];
  if (left.urgency !== right.urgency) return left.urgency - right.urgency;
  if (left.time !== right.time) return right.time - left.time;
  return left.key.localeCompare(right.key);
}

/**
 * Convert `HostPoolSnapshot` entries into `HostSessionsInput[]`.
 */
export function hostInputsFromPool(
  pool: HostPoolSnapshot,
  nameResolver: (host: StoredHost) => string = hostDisplayName,
): HostSessionsInput[] {
  return pool.orderedHostIds
    .map((hostId): PooledHostSnapshot | undefined => pool.hosts[hostId])
    .filter((entry): entry is PooledHostSnapshot => Boolean(entry))
    .map((entry) => ({
      hostId: entry.hostId,
      hostName: nameResolver(entry.host),
      machineIcon: iconFor(nameResolver(entry.host), null, entry.host),
      isForeground: entry.role === "foreground",
      stage: entry.stage,
      platform: entry.host.platform ?? null,
      headless: entry.host.headless === true,
      sessions: entry.sessions,
      error: entry.error,
    }));
}

/**
 * Build the complete Unified Agent Dashboard model across all paired machines
 * and Cloud Workspaces (strictly read-only against CloudCatalog snapshots).
 */
export function buildUnifiedDashboard(
  hostSources: readonly HostSessionsInput[],
  cloudSnapshot: CatalogSnapshot | null | undefined,
  options: UnifiedDashboardOptions = {},
): UnifiedDashboardModel {
  const includeArchived = options.includeArchived === true;
  const queryWords = (options.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const laneSet = options.lanes && options.lanes.length > 0 ? new Set(options.lanes) : null;

  const allItems: UnifiedDashboardItem[] = [];
  const hostBanners: UnifiedHostBanner[] = [];

  for (const source of hostSources) {
    if (source.stage !== "connected") {
      hostBanners.push({
        hostId: source.hostId,
        hostName: source.hostName,
        stage: source.stage,
        isForeground: source.isForeground === true,
        error: source.error ?? null,
        sessionCount: source.sessions.length,
      });
    }
    const rows = chatRows([...source.sessions]);
    for (const row of rows) {
      if (row.archived && !includeArchived) continue;
      if (row.aside && !queryWords.length) continue;
      allItems.push(hostItemFromRow(source, row));
    }
  }

  let hasStoppedCloudWorkspaces = false;
  if (cloudSnapshot) {
    for (const orgEntry of cloudSnapshot.organizations) {
      for (const workspaceItem of orgEntry.workspaces) {
        const ws = workspaceItem.workspace;
        if (ws.deletedAt) continue;
        if (ws.archivedAt && !includeArchived) continue;
        // Skip workspaces where sharing was revoked (`role === "none"`).
        if (ws.you?.role === "none") continue;
        const unified = cloudItemFromCatalog(
          orgEntry.organization.orgId,
          orgEntry.organization.name,
          workspaceItem,
          cloudSnapshot,
        );
        if (unified.origin.kind === "cloud" && unified.origin.isStopped) {
          hasStoppedCloudWorkspaces = true;
        }
        allItems.push(unified);
      }
    }
  }

  // Counts reflect origin + query filters (before lane chip filter) so lane badges stay accurate.
  const originAndQueryFiltered = allItems.filter(
    (item) => matchesOriginFilter(item, options.originFilter) && matchesUnifiedQuery(item, queryWords),
  );

  const counts: UnifiedLaneCounts = {
    needs_you: 0,
    working: 0,
    in_review: 0,
    done: 0,
    total: originAndQueryFiltered.length,
  };
  for (const item of originAndQueryFiltered) {
    counts[item.lane] += 1;
  }

  const items = originAndQueryFiltered
    .filter((item) => !laneSet || laneSet.has(item.lane))
    .sort(compareUnifiedItems);

  const groupBy: UnifiedGroupBy = options.groupBy ?? "status";
  const sections = groupBy === "machine"
    ? buildMachineSections(items)
    : buildStatusSections(items, options.includeEmptyLanes === true);

  return {
    items,
    sections,
    counts,
    hostBanners,
    hasStoppedCloudWorkspaces,
  };
}

/**
 * Convenience helper that builds the Unified Agent Dashboard directly from a
 * `HostPoolSnapshot` + `CatalogSnapshot` without touching any Cloud wake APIs.
 */
export function buildUnifiedDashboardFromPool(
  poolSnapshot: HostPoolSnapshot,
  cloudSnapshot: CatalogSnapshot | null | undefined,
  options: UnifiedDashboardOptions = {},
  nameResolver?: (host: StoredHost) => string,
): UnifiedDashboardModel {
  return buildUnifiedDashboard(hostInputsFromPool(poolSnapshot, nameResolver), cloudSnapshot, options);
}

function buildStatusSections(
  items: readonly UnifiedDashboardItem[],
  includeEmptyLanes: boolean,
): UnifiedDashboardSection[] {
  const byLane = new Map<UnifiedDashboardLane, UnifiedDashboardItem[]>(
    UNIFIED_LANES.map((lane) => [lane.id, []]),
  );
  for (const item of items) {
    byLane.get(item.lane)!.push(item);
  }
  const sections: UnifiedDashboardSection[] = [];
  for (const lane of UNIFIED_LANES) {
    const data = byLane.get(lane.id)!;
    if (data.length > 0 || includeEmptyLanes) {
      sections.push({
        key: `lane:${lane.id}`,
        title: lane.label,
        lane: lane.id,
        data,
      });
    }
  }
  return sections;
}

function buildMachineSections(items: readonly UnifiedDashboardItem[]): UnifiedDashboardSection[] {
  interface GroupBucket {
    key: string;
    title: string;
    subtitle?: string;
    originKind: "host" | "cloud";
    hostId?: string;
    orgId?: string;
    connectionStage?: ConnectionStage;
    isForeground: boolean;
    latest: number;
    data: UnifiedDashboardItem[];
  }

  const groups = new Map<string, GroupBucket>();
  for (const item of items) {
    if (item.origin.kind === "host") {
      const key = `host:${item.origin.hostId}`;
      const existing = groups.get(key) ?? {
        key,
        title: item.origin.hostName,
        subtitle: item.origin.isForeground ? "Active machine" : undefined,
        originKind: "host" as const,
        hostId: item.origin.hostId,
        connectionStage: item.origin.connectionStage,
        isForeground: item.origin.isForeground,
        latest: 0,
        data: [],
      };
      existing.data.push(item);
      existing.latest = Math.max(existing.latest, item.time);
      groups.set(key, existing);
    } else {
      const key = `cloud:${item.origin.orgId}`;
      const existing = groups.get(key) ?? {
        key,
        title: item.origin.orgName,
        subtitle: "Cloud VMs",
        originKind: "cloud" as const,
        orgId: item.origin.orgId,
        isForeground: false,
        latest: 0,
        data: [],
      };
      existing.data.push(item);
      existing.latest = Math.max(existing.latest, item.time);
      groups.set(key, existing);
    }
  }

  const ordered = [...groups.values()].sort((left, right) => {
    // Foreground host first, then other paired hosts, then Cloud organizations; newest activity tiebreaker.
    if (left.isForeground !== right.isForeground) return left.isForeground ? -1 : 1;
    if (left.originKind !== right.originKind) return left.originKind === "host" ? -1 : 1;
    if (left.latest !== right.latest) return right.latest - left.latest;
    return left.title.localeCompare(right.title);
  });

  return ordered.map((group) => ({
    key: group.key,
    title: group.title,
    ...(group.subtitle ? { subtitle: group.subtitle } : {}),
    originKind: group.originKind,
    ...(group.hostId ? { hostId: group.hostId } : {}),
    ...(group.orgId ? { orgId: group.orgId } : {}),
    ...(group.connectionStage ? { connectionStage: group.connectionStage } : {}),
    data: [...group.data].sort(compareUnifiedItems),
  }));
}

/**
 * The dashboard's lanes under the front desk, which has listed the items in `listed` already. What is left of "Needs
 * you" there, a conflict or a merge nobody has asked for, is no question to anybody: it is with what is in review. An
 * agent that could not start stays: there is nothing to review of it.
 */
export function dashboardUnderDesk(model: UnifiedDashboardModel, listed: ReadonlySet<string>): UnifiedDashboardModel {
  const items = model.items.filter((item) => !listed.has(item.key))
    .map((item): UnifiedDashboardItem => (item.lane === "needs_you" && item.hostRow?.status.status.id !== "setup_failed" ? { ...item, lane: "in_review" } : item))
    .sort(compareUnifiedItems);
  return { ...model, items, sections: buildStatusSections(items, false) };
}
