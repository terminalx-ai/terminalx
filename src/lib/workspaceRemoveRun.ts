import { useSyncExternalStore } from "react";
import type { ArchiveFailure } from "@terminalx/portable/workspace";
import { errorMessage, type WorkspaceRemoveOptions } from "@/lib/api";
import { archiveFailure } from "@/lib/archiveScript";
import { closeWorkspaceRemove, getDialogs, openWorkspaceRemove, type WorkspaceRemoveRequest } from "@/lib/dialogs";
import { holdQuit } from "@/lib/quitWarning";
import { forgetWorkspaceSize } from "@/lib/workspaceSizes";
import type { WorkspaceHost } from "@/lib/workspaceRemoval";
import { reportBranchOutcome } from "@/lib/worktreeConfirm";
import type { WorkspaceDisposition } from "@/types/session";

/**
 * Single-workspace removals run outside `WorkspaceRemoveDialog` so closing the
 * dialog never blocks the app and the user can keep working while a large
 * worktree or archive script finishes removing on disk.
 */
export interface WorkspaceRemovalJob {
  id: number;
  key: string;
  request: WorkspaceRemoveRequest;
  host: WorkspaceHost;
  options: WorkspaceRemoveOptions;
  /** Snapshot from before removal so archive-failure retries keep expected sessions and branch state. */
  disposition: WorkspaceDisposition | null;
  deleteConversations: boolean;
  deleteBranch: boolean;
  status: "running" | "done" | "failed";
  error: string | null;
  archiveFailure: ArchiveFailure | null;
  /** True when the removal failed with a non-archive error and needs a fresh disposition check. */
  needsRecheck: boolean;
}

export interface StartWorkspaceRemovalInput {
  request: WorkspaceRemoveRequest;
  host: WorkspaceHost;
  options: WorkspaceRemoveOptions;
  disposition: WorkspaceDisposition | null;
  deleteConversations: boolean;
  deleteBranch: boolean;
}

let nextId = 1;
let jobs: WorkspaceRemovalJob[] = [];
let quitRelease: (() => void) | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function syncQuitHold() {
  const running = jobs.some((job) => job.status === "running");
  if (running && !quitRelease) {
    quitRelease = holdQuit("A workspace removal is still running. If you quit now, the worktree may be left half removed.");
  } else if (!running && quitRelease) {
    quitRelease();
    quitRelease = null;
  }
}

function setJobs(next: WorkspaceRemovalJob[]) {
  jobs = next;
  syncQuitHold();
  for (const listener of listeners) listener();
}

export function workspaceRemoveKey(request: Pick<WorkspaceRemoveRequest, "projectPath" | "path" | "host">): string {
  return request.host?.key ?? `local:${request.projectPath}\0${request.path}`;
}

export function getWorkspaceRemovalJobs(): readonly WorkspaceRemovalJob[] {
  return jobs;
}

export function useWorkspaceRemovalJobs(): readonly WorkspaceRemovalJob[] {
  return useSyncExternalStore(subscribe, () => jobs, () => jobs);
}

export function useWorkspaceRemovalJob(key: string | null): WorkspaceRemovalJob | null {
  const all = useWorkspaceRemovalJobs();
  if (!key) return null;
  return all.find((job) => job.key === key) ?? null;
}

/**
 * Start removing a workspace in the background and immediately close the modal
 * dialog so the user is free to interact with the rest of the app.
 */
export function startWorkspaceRemoval(input: StartWorkspaceRemovalInput): WorkspaceRemovalJob {
  const key = input.host.key;
  const existing = jobs.find((job) => job.key === key && job.status === "running");
  if (existing) {
    closeWorkspaceRemove();
    return existing;
  }
  const id = nextId++;
  const { removalJobId: _ignored, ...baseRequest } = input.request;
  const job: WorkspaceRemovalJob = {
    id,
    key,
    request: baseRequest,
    host: input.host,
    options: input.options,
    disposition: input.disposition,
    deleteConversations: input.deleteConversations,
    deleteBranch: input.deleteBranch,
    status: "running",
    error: null,
    archiveFailure: null,
    needsRecheck: false,
  };
  setJobs([...jobs.filter((entry) => entry.key !== key), job]);
  closeWorkspaceRemove();

  const updateIfCurrent = (patch: Partial<WorkspaceRemovalJob>) => {
    const current = jobs.find((entry) => entry.id === id);
    if (!current) return false;
    setJobs(jobs.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
    return true;
  };

  void input.host
    .remove(input.options)
    .then(
      (report) => {
        if (key.startsWith("local:")) forgetWorkspaceSize(input.request.path);
        if (!updateIfCurrent({ status: "done", error: null, archiveFailure: null, needsRecheck: false })) return;
        const openDialog = getDialogs().workspaceRemove;
        if (openDialog && (openDialog.removalJobId === id || workspaceRemoveKey(openDialog) === key)) {
          closeWorkspaceRemove();
        }
        void reportBranchOutcome(report);
      },
      async (err) => {
        const message = errorMessage(err);
        const failed = archiveFailure(message);
        if (failed) {
          // An archive script can run for minutes and modify the checkout before
          // failing; re-read disposition so "Remove anyway" and retries confirm
          // against the current checkout instead of a stale pre-removal snapshot.
          let freshDisposition: WorkspaceDisposition | null = null;
          let recheckError: string | null = null;
          try {
            freshDisposition = await input.host.disposition({ fetch: true });
          } catch (recheckErr) {
            recheckError = errorMessage(recheckErr);
          }
          if (!updateIfCurrent({ status: "failed", disposition: freshDisposition, error: recheckError, archiveFailure: failed, needsRecheck: false })) return;
        } else {
          if (!updateIfCurrent({ status: "failed", error: message, archiveFailure: null, needsRecheck: true })) return;
        }
        // Reopen or update the dialog to surface the failure or archive-script
        // consent when no other workspace's dialog is open, including when the
        // user reopened this workspace from the menu while removal was running.
        const openDialog = getDialogs().workspaceRemove;
        if (!openDialog || openDialog.removalJobId === id || workspaceRemoveKey(openDialog) === key) {
          openWorkspaceRemove({ ...baseRequest, host: input.host, removalJobId: id });
        }
      },
    );

  return job;
}

/** Dismiss a finished or failed job from the corner indicator. Running jobs cannot be dismissed. */
export function dismissWorkspaceRemoval(key: string) {
  const next = jobs.filter((job) => !(job.key === key && job.status !== "running"));
  if (next.length !== jobs.length) setJobs(next);
}

/** For tests: forget all single-workspace removal jobs and release any quit hold. */
export function resetWorkspaceRemovals() {
  setJobs([]);
}
