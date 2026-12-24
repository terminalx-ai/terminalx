import type { CloudWorkspaceListItem, CloudWorkspaceOperation } from "@/lib/api";
import { resuming } from "@/lib/cloudLifecycle";
import { formatDuration } from "@/lib/time";

/** A resume usually takes well under a minute; past it, the wait says it is a long one. */
export const SLOW_RESUME_MS = 60_000;
export const SLOW_RESUME = "This is taking longer than usual.";

export interface ResumeProgress {
  /** How long it has been, as "4m 12s". */
  elapsed: string;
  /** What is being waited for, from the server's own stage. */
  step: string;
  slow: boolean;
}

const STARTING_MACHINE = "Starting the machine.";
const STEPS: Partial<Record<CloudWorkspaceOperation["stage"], string>> = {
  bootstrapping: "The machine is on. Preparing TerminalX on it.",
  "connecting-relay": "The machine is on. Waiting for TerminalX on it to connect.",
  ready: "The machine is ready. Opening the connection.",
};

/**
 * How far a workspace's resume is. `askedAt` is when this window asked for it:
 * the list only has the resume once the server answers. Null when nothing resumes.
 */
export function resumeProgress(item: CloudWorkspaceListItem | null, now: number, askedAt?: number | null): ResumeProgress | null {
  const operation = item && resuming(item) ? item.latestOperation : null;
  const startedAt = Number.isFinite(operation?.createdAt) ? operation!.createdAt : askedAt;
  if (startedAt == null) return null;
  const ms = Math.max(0, now - startedAt);
  return { elapsed: formatDuration(ms), step: (operation && STEPS[operation.stage]) ?? STARTING_MACHINE, slow: ms >= SLOW_RESUME_MS };
}

/** The step, and that it is slow, in one line. */
export function resumeReason({ step, slow }: ResumeProgress): string {
  return slow ? `${step} ${SLOW_RESUME}` : step;
}
