import type { AutomationRun } from "@/types/automations";

/**
 * Whether a run did nothing because its agent could not be started. A look for tickets or pull requests that could not
 * be made is recorded with the same status, but no work was due then, and the list says it until a look succeeds.
 */
export function couldNotStart(run: AutomationRun): boolean {
  return run.status === "skippedUnavailable" && (run.trigger === "scheduled" || run.trigger === "manual" || !!(run.issue ?? run.pullRequest));
}

/** Whether a run was to do something and did not get it done. Stopped by a person is not that. */
export function endedBadly(run: AutomationRun): boolean {
  return run.status === "failed" || run.status === "timedOut" || couldNotStart(run);
}

/** Whether the run's message still waits in the queue of the session it goes on in: the turn there is not its own. */
export function waitsInQueue(run: AutomationRun): boolean {
  return !!run.continued && run.continued.message == null;
}

/** Whether that queue is paused: the run, and those after it, wait until a person resumes it. */
export function heldByPause(run: AutomationRun): boolean {
  return run.status === "pending" && waitsInQueue(run) && !!run.continued?.paused;
}
