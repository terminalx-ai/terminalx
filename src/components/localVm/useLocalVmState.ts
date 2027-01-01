import { useSyncExternalStore } from "react";
import { errorMessage } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";
import { localVmRequest } from "@/lib/localVm";
import type { LocalVmState, LocalVmTask, LocalVmTaskStatus } from "@/types/localVm";

const ACTIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;
const FINISHED_TASK_STATUSES = new Set<LocalVmTaskStatus>(["completed", "failed", "canceled", "abandoned"]);
const TERMINAL_PROVISION_STATUSES = new Set([
  "ready",
  "completed",
  "adopted",
  "failed",
  "canceled",
  "deleted",
  "stopped",
]);

interface LocalVmSnapshot {
  state: LocalVmState | null;
  error: string | null;
  refreshing: boolean;
}

const EMPTY: LocalVmSnapshot = { state: null, error: null, refreshing: false };
let snapshot: LocalVmSnapshot = EMPTY;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let stopResume: (() => void) | undefined;
let reading: Promise<void> | null = null;

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key) || !deepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

function hasActiveWork(state: LocalVmState): boolean {
  for (const task of Object.values(state.tasks)) {
    if (!FINISHED_TASK_STATUSES.has(task.status)) return true;
  }
  for (const env of Object.values(state.environments)) {
    if (env.deletedAt) continue;
    if (env.provision && !TERMINAL_PROVISION_STATUSES.has(env.provision.status)) return true;
    const setup = env.setup;
    if (setup) {
      if (setup.status === "queued" || setup.status === "working") return true;
      if (setup.action?.status === "working") return true;
      if (setup.steps.some((step) => step.state === "working")) return true;
      if (setup.operations && Object.values(setup.operations).some((op) => op.receipt.status === "working")) {
        return true;
      }
    }
  }
  return false;
}

function nextPollDelayMs(state: LocalVmState | null): number | null {
  if (!state?.enabled) return null;
  return hasActiveWork(state) ? ACTIVE_POLL_MS : IDLE_POLL_MS;
}

function scheduleNext() {
  clearTimeout(timer);
  timer = undefined;
  if (!listeners.size) return;
  const delay = nextPollDelayMs(snapshot.state);
  if (delay === null) return;
  timer = setTimeout(() => {
    timer = undefined;
    if (typeof document !== "undefined" && document.hidden) return;
    void runRefresh(true);
  }, delay);
}

function publish(next: LocalVmSnapshot) {
  const nextState = deepEqual(snapshot.state, next.state) ? snapshot.state : next.state;
  if (nextState === snapshot.state && next.error === snapshot.error && next.refreshing === snapshot.refreshing) {
    return;
  }
  snapshot = { state: nextState, error: next.error, refreshing: next.refreshing };
  for (const listener of listeners) listener();
}

function runRefresh(background: boolean): Promise<void> {
  if (reading) return reading;
  clearTimeout(timer);
  timer = undefined;
  if (!background) publish({ ...snapshot, refreshing: true });
  reading = localVmRequest("state", {})
    .then((state) => {
      if (!state || !state.tasks || !state.environments) {
        throw new Error("Local VM state is unavailable from this runtime.");
      }
      // A poll begun before submit must not erase its subsequently acknowledged journal record.
      const tasks = { ...state.tasks };
      for (const task of Object.values(snapshot.state?.tasks ?? {})) {
        const next = tasks[task.target.taskId];
        if (!next || task.updatedAt > next.updatedAt || task.lastEventSeq > next.lastEventSeq) {
          tasks[task.target.taskId] = task;
        }
      }
      publish({ state: { ...state, tasks }, error: null, refreshing: false });
    })
    .catch((error) => publish({ ...snapshot, error: errorMessage(error), refreshing: false }))
    .finally(() => {
      reading = null;
      scheduleNext();
    });
  return reading;
}

/** All visible cards/settings share one serial read loop. This never calls task.submit. */
export function refreshLocalVmState(): Promise<void> {
  return runRefresh(false);
}

/** Read after any in-flight poll, so a pre-mutation response cannot hide its result. */
export async function reconcileLocalVmState(): Promise<void> {
  if (reading) await reading;
  await runRefresh(true);
}

/** Keep the acknowledged journal record visible even if the next read loses its reply. */
export function acknowledgeLocalVmTask(task: LocalVmTask) {
  if (snapshot.state) {
    publish({ ...snapshot, state: { ...snapshot.state, tasks: { ...snapshot.state.tasks, [task.target.taskId]: task } } });
    if (!reading) scheduleNext();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void runRefresh(true);
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      stopResume = onAppResume(() => {
        if (listeners.size) void runRefresh(true);
      });
    }
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(timer);
      timer = undefined;
      stopResume?.();
      stopResume = undefined;
    }
  };
}
const noopSubscribe = () => () => {};
const getSnapshot = () => snapshot;
const getEmpty = () => EMPTY;

export function useLocalVmState(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : noopSubscribe, enabled ? getSnapshot : getEmpty, getEmpty);
}
