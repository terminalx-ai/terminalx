import type { Tone } from "@/components/ui/page";
import type { AutomationRunStatus } from "@/types/automations";

/** A run's outcome in a word. */
export const RUN_LABEL: Record<AutomationRunStatus, string> = {
  pending: "Starting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  timedOut: "Timed out",
  skippedPrecheck: "Nothing new",
  skippedMissed: "Missed",
  skippedUnavailable: "Unavailable",
};

export const isLive = (status: AutomationRunStatus | null | undefined) => status === "pending" || status === "running";
export const didNotWork = (status: AutomationRunStatus | null | undefined) => status === "failed" || status === "timedOut";
/** One that found no agent did not work either, but a last outcome alone does not tell it from a look that failed. */
export const mayNotHaveWorked = (status: AutomationRunStatus | null | undefined) => didNotWork(status) || status === "skippedUnavailable";

/** A first check that found nothing to do is a quiet success, and a run someone stopped is nobody's fault. */
export function runTone(status: AutomationRunStatus | null | undefined): Tone {
  if (status === "completed") return "done";
  if (isLive(status)) return "working";
  if (didNotWork(status)) return "failed";
  if (status === "skippedMissed" || status === "skippedUnavailable") return "attention";
  return "neutral";
}
