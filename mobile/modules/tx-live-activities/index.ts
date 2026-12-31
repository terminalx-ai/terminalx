/**
 * TypeScript contract for iOS ActivityKit Live Activities and Android 16
 * Promoted Ongoing Live Updates (`TxLiveActivities`).
 *
 * Gracefully degrades to a safe no-op when the native module is not linked
 * (Expo Go, web, Vitest).
 *
 * MIT License — TerminalX Mobile.
 */
import { requireOptionalNativeModule } from "expo";

export type AgentTurnStatus =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export type LiveActivityPrivacyMode = "everything" | "sessionName" | "nothing";

export interface AgentLiveActivityPayload {
  sessionId: string;
  hostName: string;
  status: AgentTurnStatus;
  title: string;
  detail: string;
  /** Short chip text displayed on Android 16 Live Update status chips / iOS compact island. */
  shortChip?: string;
  /** Optional 0..1 progress indicator. */
  progress?: number | null;
  updatedAtMs?: number;
  /** Lock-screen redaction mode aligned with Settings -> Notifications -> Lock screen -> Show (28.04). */
  privacyMode?: LiveActivityPrivacyMode;
  /** True when prompt/tool/file detail or session/host identity is redacted on lock screen. */
  redacted?: boolean;
  /** Inline Allow/Deny or answer buttons are only permitted when privacyMode === "everything". */
  allowInlineActions?: boolean;
  /** Semantic status accent color as the app draws it in the dark (`src/ui/theme.tsx`). */
  accentColorHex?: string;
  /** The session's name alone, for a row beside others (omitted in "nothing" mode). */
  sessionTitle?: string;
  /** Optional project name (omitted outside "everything" mode). */
  projectName?: string;
}

export type LiveActivityDismissalPolicy = "default" | "immediate";

export interface TxLiveActivitiesNativeModule {
  areActivitiesEnabled(): boolean;
  canPostPromotedNotifications?(): boolean;
  /** Whether one activity can stand for every session (iOS; see `live-activity-group.ts`). */
  showsAllSessions?(): boolean;
  /** The computer has said that nothing changed for this session: what is shown is as true as that. Only the grouped activity asks for it. */
  confirmActivity?(sessionId: string, heardAtMs: number): Promise<void>;
  startActivity(payload: Record<string, unknown>): Promise<string | null>;
  updateActivity(activityId: string, payload: Record<string, unknown>): Promise<boolean>;
  endActivity(activityId: string, dismissalPolicy: LiveActivityDismissalPolicy): Promise<boolean>;
  endAllActivities(): Promise<number>;
  setActiveSessionOnScreen?(sessionId: string | null): void;
  openPromotionSettings?(): Promise<boolean>;
}

export function getTxLiveActivitiesModule(): TxLiveActivitiesNativeModule | null {
  try {
    return requireOptionalNativeModule<TxLiveActivitiesNativeModule>("TxLiveActivities");
  } catch {
    return null;
  }
}

/** Returns a concise status chip label for Dynamic Island & Android 16 Live Updates (28.01-28.04). */
export function shortChipForStatus(
  status: AgentTurnStatus,
  privacyMode: LiveActivityPrivacyMode = "everything",
): string {
  if (privacyMode === "nothing") {
    return status === "completed" ? "Done" : "Active";
  }
  switch (status) {
    case "starting":
      return "Starting";
    case "running":
      return "Working";
    case "waiting_for_approval":
      return "Approve";
    case "waiting_for_input":
      return "Answer";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stale":
      return "Idle";
  }
}

/** The app's own colour for a state in the dark (`src/ui/theme.tsx`): the island and the card are black. */
export function accentColorForStatus(
  status: AgentTurnStatus,
  privacyMode: LiveActivityPrivacyMode = "everything",
): string {
  if (privacyMode === "nothing") return "#a0a0a6";
  switch (status) {
    case "starting":
    case "running":
      return "#7db0ff";
    case "waiting_for_approval":
    case "waiting_for_input":
      return "#f2b95a";
    case "completed":
      return "#62d991";
    case "failed":
      return "#ff7a7a";
    case "stale":
      return "#a0a0a6";
  }
}

export function isLiveActivitiesEnabled(nativeModule?: TxLiveActivitiesNativeModule | null): boolean {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return false;
  try {
    return mod.areActivitiesEnabled();
  } catch {
    return false;
  }
}

export function canPostPromotedLiveUpdates(nativeModule?: TxLiveActivitiesNativeModule | null): boolean {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod?.canPostPromotedNotifications) return false;
  try {
    return mod.canPostPromotedNotifications();
  } catch {
    return false;
  }
}

export async function startAgentLiveActivity(
  payload: AgentLiveActivityPayload,
  nativeModule?: TxLiveActivitiesNativeModule | null,
): Promise<string | null> {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return null;
  const privacyMode = payload.privacyMode ?? "everything";
  const redacted = payload.redacted ?? privacyMode !== "everything";
  const allowInlineActions =
    payload.allowInlineActions ??
    (privacyMode === "everything" &&
      (payload.status === "waiting_for_approval" || payload.status === "waiting_for_input"));
  return mod.startActivity({
    ...payload,
    privacyMode,
    redacted,
    allowInlineActions,
    accentColorHex: payload.accentColorHex ?? accentColorForStatus(payload.status, privacyMode),
    shortChip: payload.shortChip ?? shortChipForStatus(payload.status, privacyMode),
    updatedAtMs: payload.updatedAtMs ?? Date.now(),
  });
}

export async function updateAgentLiveActivity(
  activityId: string,
  payload: Omit<AgentLiveActivityPayload, "sessionId" | "hostName"> & { sessionId?: string; hostName?: string },
  nativeModule?: TxLiveActivitiesNativeModule | null,
): Promise<boolean> {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return false;
  const privacyMode = payload.privacyMode ?? "everything";
  const redacted = payload.redacted ?? privacyMode !== "everything";
  const allowInlineActions =
    payload.allowInlineActions ??
    (privacyMode === "everything" &&
      (payload.status === "waiting_for_approval" || payload.status === "waiting_for_input"));
  return mod.updateActivity(activityId, {
    ...payload,
    privacyMode,
    redacted,
    allowInlineActions,
    accentColorHex: payload.accentColorHex ?? accentColorForStatus(payload.status, privacyMode),
    shortChip: payload.shortChip ?? shortChipForStatus(payload.status, privacyMode),
    updatedAtMs: payload.updatedAtMs ?? Date.now(),
  });
}

export async function endAgentLiveActivity(
  activityId: string,
  dismissalPolicy: LiveActivityDismissalPolicy = "default",
  nativeModule?: TxLiveActivitiesNativeModule | null,
): Promise<boolean> {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return false;
  return mod.endActivity(activityId, dismissalPolicy);
}

export async function endAllAgentLiveActivities(
  nativeModule?: TxLiveActivitiesNativeModule | null,
): Promise<number> {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return 0;
  return mod.endAllActivities();
}

export function syncActiveSessionOnScreen(
  sessionId: string | null,
  nativeModule?: TxLiveActivitiesNativeModule | null,
): void {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  mod?.setActiveSessionOnScreen?.(sessionId);
}
