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
}

export type LiveActivityDismissalPolicy = "default" | "immediate";

export interface TxLiveActivitiesNativeModule {
  areActivitiesEnabled(): boolean;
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

/** Returns a concise status chip label for Dynamic Island & Android 16 Live Updates. */
export function shortChipForStatus(status: AgentTurnStatus): string {
  switch (status) {
    case "starting":
      return "Starting";
    case "running":
      return "Working";
    case "waiting_for_approval":
      return "Approve";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stale":
      return "Idle";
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

export async function startAgentLiveActivity(
  payload: AgentLiveActivityPayload,
  nativeModule?: TxLiveActivitiesNativeModule | null,
): Promise<string | null> {
  const mod = nativeModule !== undefined ? nativeModule : getTxLiveActivitiesModule();
  if (!mod) return null;
  return mod.startActivity({
    ...payload,
    shortChip: payload.shortChip ?? shortChipForStatus(payload.status),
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
  return mod.updateActivity(activityId, {
    ...payload,
    shortChip: payload.shortChip ?? shortChipForStatus(payload.status),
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
