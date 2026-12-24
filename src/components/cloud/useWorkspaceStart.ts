import { useEffect, useRef, useState } from "react";
import type { CloudWorkspaceListItem } from "@/lib/api";
import { refreshCloudCatalog, resumeCloudWorkspace } from "@/lib/cloudCatalog";
import { reconnectCloudWorkspace } from "@/lib/cloudConnections";
import { lifecycleErrorMessage, operationFailureText, resumeFailed, resuming } from "@/lib/cloudLifecycle";
import { SLOW_RESUME_MS } from "@/lib/cloudResuming";
import { errorCode } from "@/lib/cloudTerminals";

/** A workspace that runs connects within seconds; past this, connecting afresh is offered. */
const SLOW_CONNECT_MS = 20_000;
/** The server is on it already: the answer to a second start while the first still runs. */
const ALREADY_STARTING = "cloud_workspace_operation_in_progress";

type Waiting = "stopped" | "starting" | "connecting" | null;

export interface WorkspaceStart {
  /** The press that helps now; null while waiting is all there is to do. */
  action: { label: string; busyLabel: string; run: () => void } | null;
  /** A press is being answered. */
  busy: boolean;
  /** Why the last start was refused, or failed. */
  note: string | null;
  /** What the last press found, when it was no error. */
  answer: string | null;
  /** When the wait began, for a workspace that is starting. */
  startedAt: number | null;
}

/**
 * The way on from a page whose workspace is not connected. A stopped one can
 * be started. One that is starting needs nothing at first (a second start
 * would only be refused), but a start can hang, or never reach the server: once
 * it is slow it can be tried again, which asks for the start once more and
 * connects afresh. A running one that does not connect is only connected
 * afresh, and that is all someone who may not start it can do.
 */
export function useWorkspaceStart(
  cloud: { orgId: string; workspaceId: string; asleep: boolean; comingUp: boolean; connected: boolean } | null,
  item: CloudWorkspaceListItem | null,
  mayStart: boolean,
): WorkspaceStart {
  const waiting: Waiting = !cloud || cloud.connected ? null : cloud.comingUp ? "starting" : cloud.asleep ? "stopped" : "connecting";
  const key = cloud ? `${cloud.orgId}:${cloud.workspaceId}` : "";
  const seen = useRef<{ of: string; at: number }>({ of: "", at: 0 });
  if (seen.current.of !== `${key}:${waiting}`) seen.current = { of: `${key}:${waiting}`, at: Date.now() };
  const listedAt = item && resuming(item) ? item.latestOperation?.createdAt : null;
  const startedAt = waiting === "starting" && Number.isFinite(listedAt) ? listedAt! : seen.current.at;
  const slowAt = waiting === "starting" ? startedAt + SLOW_RESUME_MS : waiting === "connecting" ? startedAt + SLOW_CONNECT_MS : null;

  const [, setNow] = useState(0);
  useEffect(() => {
    const left = slowAt === null ? 0 : slowAt - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), left);
    return () => clearTimeout(timer);
  }, [slowAt]);
  const slow = slowAt !== null && Date.now() >= slowAt;

  const asking = useRef<string | null>(null);
  const [state, setState] = useState<{ key: string; waiting: Waiting; busy: boolean; error: string | null; answer: string | null }>({ key: "", waiting: null, busy: false, error: null, answer: null });
  const run = () => {
    if (!cloud || !waiting || asking.current === key) return;
    const target = { orgId: cloud.orgId, workspaceId: cloud.workspaceId };
    asking.current = key;
    setState({ key, waiting, busy: true, error: null, answer: null });
    void (async () => {
      let error: string | null = null;
      let answer = waiting === "stopped" ? null : waiting === "starting" ? "Asked for the start again." : "Connecting again.";
      try {
        if (waiting !== "connecting" && mayStart && item) await resumeCloudWorkspace(item);
        else if (waiting === "starting") answer = "Connecting again.";
      } catch (cause) {
        const code = errorCode(cause);
        if (waiting === "starting" && code === ALREADY_STARTING) answer = "The cloud is still working on this start.";
        else error = lifecycleErrorMessage(code);
      }
      if (waiting !== "stopped") {
        reconnectCloudWorkspace(target);
        await refreshCloudCatalog(target.orgId).catch(() => undefined);
      }
      if (asking.current === key) asking.current = null;
      setState((current) => (current.key === key ? { key, waiting, busy: false, error, answer: error ? null : answer } : current));
    })();
  };

  const mine = state.key === key ? state : null;
  const lastFailed = !!item && resumeFailed(item);
  const label = waiting === "stopped" ? (mayStart && item ? (lastFailed ? "Try again" : "Start workspace") : null) : slow ? "Try again" : null;
  const failed = waiting === "stopped" && lastFailed && item?.latestOperation ? `The last start failed. ${operationFailureText(item.latestOperation)}` : null;
  return {
    action: label ? { label, busyLabel: waiting === "stopped" ? "Starting workspace…" : "Trying again…", run } : null,
    busy: !!mine?.busy,
    note: waiting ? (mine?.error ?? (mine?.busy ? null : failed)) : null,
    // Only while that wait goes on: a later one starts with nothing said.
    answer: mine && mine.waiting === waiting ? mine.answer : null,
    startedAt: waiting === "starting" ? startedAt : null,
  };
}
