import type { StatusDescription } from "@terminalx/portable/sessionStatus";
import type { AccountStatus } from "@/lib/api";
import type { Project } from "@/types/session";

/**
 * Saved filter chips and status grouping for the command palette's Sessions tab
 * (PRO-197, screen 07.03). Chip selection and custom saved filters are stored
 * per account so one account's filters never bleed into another's.
 */

export type SessionStatusGroupId = "needs" | "working" | "review" | "idle" | "archived";

export const SESSION_STATUS_GROUPS: readonly { id: SessionStatusGroupId; label: string }[] = [
  { id: "needs", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "review", label: "In review" },
  { id: "idle", label: "Idle" },
  { id: "archived", label: "Archived" },
];

const NEEDS_STATUS_IDS = new Set([
  "needs_permission",
  "needs_answer",
  "review_plan",
  "setup_failed",
  "turn_failed",
  "needs_attention",
  "merge_conflict",
  "checks_failing",
]);

const PULL_REQUEST_TROUBLE_IDS = new Set(["merge_conflict", "checks_failing"]);

const WORKING_STATUS_IDS = new Set([
  "stopping",
  "setting_up",
  "going_on",
  "working",
  "background",
]);

const REVIEW_STATUS_IDS = new Set([
  "open_pr",
  "checks_running",
  "ready_to_merge",
  "in_merge_queue",
  "draft",
  "merged",
]);

/** Map a session's sidebar status (plus archived flag) into its Sessions tab group. */
export function sessionStatusBucket(status: Pick<StatusDescription, "id">, archived = false, needsYou?: boolean): SessionStatusGroupId {
  if (archived) return "archived";
  if (needsYou) return "needs";
  // Known not to wait for the reader: a pull request in trouble is still one in review.
  if (needsYou === false && NEEDS_STATUS_IDS.has(status.id)) return PULL_REQUEST_TROUBLE_IDS.has(status.id) ? "review" : "idle";
  if (NEEDS_STATUS_IDS.has(status.id)) return "needs";
  if (WORKING_STATUS_IDS.has(status.id)) return "working";
  if (REVIEW_STATUS_IDS.has(status.id)) return "review";
  return "idle";
}

export interface PaletteSavedFilter {
  id: string;
  label: string;
  /** Optional text query saved with the filter. */
  query: string;
  /** Underlying built-in chip id ("all", "needs", "mine", "working", or "project:<path>"). */
  baseChipId: string;
}

export interface AccountPaletteFilterState {
  activeChipId: string;
  saved: PaletteSavedFilter[];
}

export type BuiltinSessionChip =
  | { id: "all"; kind: "all"; label: string }
  | { id: "needs"; kind: "needs"; label: string; count: number }
  | { id: "mine"; kind: "mine"; label: string }
  | { id: `project:${string}`; kind: "project"; label: string; projectPath: string; project?: Project }
  | { id: "working"; kind: "working"; label: string };

export type SessionFilterChip =
  | BuiltinSessionChip
  | (PaletteSavedFilter & { kind: "saved" });

const STORAGE_KEY = "raccoon.palette.sessionFilters";

/** Account key mirroring sidebarFilter: signed-in email, or "local" when signed out. */
export function paletteFilterOwner(status: AccountStatus | null | undefined): string {
  return status?.state === "signed-in" && status.identity?.email ? status.identity.email : "local";
}

function defaultState(): AccountPaletteFilterState {
  return { activeChipId: "all", saved: [] };
}

function readAllStored(): Record<string, AccountPaletteFilterState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, AccountPaletteFilterState> = {};
    for (const [owner, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const saved = Array.isArray(record.saved)
        ? record.saved.filter((item): item is PaletteSavedFilter =>
            !!item
            && typeof item === "object"
            && typeof (item as PaletteSavedFilter).id === "string"
            && typeof (item as PaletteSavedFilter).label === "string"
            && typeof (item as PaletteSavedFilter).query === "string"
            && typeof (item as PaletteSavedFilter).baseChipId === "string",
          )
        : [];
      const activeChipId = typeof record.activeChipId === "string" ? record.activeChipId : "all";
      out[owner] = { activeChipId, saved };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAllStored(data: Record<string, AccountPaletteFilterState>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
}

/** Read an account's remembered Sessions tab filter state. */
export function loadPaletteFilters(owner: string): AccountPaletteFilterState {
  const all = readAllStored();
  return all[owner] ?? defaultState();
}

/** Remember which Sessions tab chip an account picked. */
export function setActivePaletteFilter(owner: string, chipId: string): AccountPaletteFilterState {
  const all = readAllStored();
  const current = all[owner] ?? defaultState();
  const next: AccountPaletteFilterState = { ...current, activeChipId: chipId };
  all[owner] = next;
  writeAllStored(all);
  return next;
}

/** Save a named custom filter chip for an account and make it active. */
export function savePaletteFilter(
  owner: string,
  input: { label: string; query: string; baseChipId: string },
): { state: AccountPaletteFilterState; created: PaletteSavedFilter } {
  const label = input.label.trim().replace(/\s+/g, " ");
  const query = input.query.trim();
  const baseChipId = input.baseChipId.startsWith("saved:") ? "all" : (input.baseChipId || "all");
  const all = readAllStored();
  const current = all[owner] ?? defaultState();
  const existing = current.saved.find((item) => item.label.toLocaleLowerCase() === label.toLocaleLowerCase());
  const created: PaletteSavedFilter = existing
    ? { ...existing, label, query, baseChipId }
    : { id: `saved:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`, label, query, baseChipId };
  const saved = existing
    ? current.saved.map((item) => (item.id === existing.id ? created : item))
    : [...current.saved, created];
  const next: AccountPaletteFilterState = { activeChipId: created.id, saved };
  all[owner] = next;
  writeAllStored(all);
  return { state: next, created };
}

/** Delete a saved filter chip for an account; falls back to "all" if it was active. */
export function removePaletteFilter(owner: string, chipId: string): AccountPaletteFilterState {
  const all = readAllStored();
  const current = all[owner] ?? defaultState();
  const saved = current.saved.filter((item) => item.id !== chipId);
  const activeChipId = current.activeChipId === chipId ? "all" : current.activeChipId;
  const next: AccountPaletteFilterState = { activeChipId, saved };
  all[owner] = next;
  writeAllStored(all);
  return next;
}

/** Build the ordered list of chips for the Sessions tab (screen 07.03). */
export function buildSessionFilterChips(
  projects: readonly Project[],
  saved: readonly PaletteSavedFilter[],
  needsCount: number,
): SessionFilterChip[] {
  const projectChips: BuiltinSessionChip[] = projects
    .filter((project) => !project.archived)
    .map((project) => ({
      id: `project:${project.path}`,
      kind: "project",
      label: project.name,
      projectPath: project.path,
      project,
    }));
  return [
    { id: "all", kind: "all", label: "All" },
    { id: "needs", kind: "needs", label: "Needs you", count: needsCount },
    { id: "mine", kind: "mine", label: "Mine" },
    ...projectChips,
    { id: "working", kind: "working", label: "Working" },
    ...saved.map((item) => ({ ...item, kind: "saved" as const })),
  ];
}

export interface SessionChipTarget {
  projectPath: string;
  archived?: boolean;
  isLocal: boolean;
  isMine: boolean;
  status: Pick<StatusDescription, "id">;
  /** Whether Overview lists it under Needs you. Absent: what its status says. */
  needsYou?: boolean;
  searchText: string;
}

/** Evaluate whether a session passes a Sessions tab filter chip. */
export function sessionMatchesFilterChip(
  target: SessionChipTarget,
  chipId: string,
  saved: readonly PaletteSavedFilter[],
): boolean {
  if (chipId === "all") return true;
  if (chipId === "needs") return !target.archived && sessionStatusBucket(target.status, false, target.needsYou) === "needs";
  if (chipId === "working") return !target.archived && sessionStatusBucket(target.status, false) === "working";
  if (chipId === "mine") return target.isMine;
  if (chipId.startsWith("project:")) {
    const projectPath = chipId.slice("project:".length);
    return target.projectPath === projectPath;
  }
  const custom = saved.find((item) => item.id === chipId);
  if (!custom) return true;
  if (!sessionMatchesFilterChip(target, custom.baseChipId, saved)) return false;
  if (!custom.query.trim()) return true;
  const hay = target.searchText.toLocaleLowerCase();
  const tokens = custom.query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return tokens.every((token) => hay.includes(token));
}
