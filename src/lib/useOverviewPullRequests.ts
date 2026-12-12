import { useEffect, useMemo, useState } from "react";
import type { RightPanelPullRequestSummary } from "@/components/layout/RightPanelNewTabHub";
import type { AgentEvent } from "@/types/events";
import { gh } from "./api";
import { extractOverviewPullRequests, normalizePrState } from "./rightPanelOverview";
import { prIdentity } from "./sessionPrs";

type Snapshot = {
  key: string;
  links: RightPanelPullRequestSummary[];
  stale?: boolean;
  live: Map<string, RightPanelPullRequestSummary>;
};

/** Only active, local Git overviews supply a session ID. */
export function useOverviewPullRequests(
  cwd: string,
  sessionId: string | undefined,
  events: readonly AgentEvent[],
  version: number,
  refreshKey: string,
) {
  const key = JSON.stringify([cwd, sessionId]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const current = snapshot?.key === key ? snapshot : undefined;
  const rows = useMemo(
    () => extractOverviewPullRequests(events, current?.links ?? []),
    [events, version, current?.links],
  );
  // Streaming text must not restart the request on every token.
  const urls = rows.flatMap((row) => row.url ? [prIdentity(row.url)] : []).join("\n");

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void gh.associationsBatch([sessionId]).then((bySession) => {
      if (cancelled) return;
      const links = (bySession[sessionId] ?? [])
        .filter((row) => row.scope.kind === "local")
        .map((row) => ({ number: row.number, title: row.head, url: row.url }));
      setSnapshot((prev) => prev?.key === key ? { ...prev, links } : { key, links, live: new Map() });
    }).catch(() => { /* Transcript URLs can still be checked independently. */ });
    return () => { cancelled = true; };
  }, [key, sessionId, refreshKey]);

  useEffect(() => {
    if (!sessionId || !urls) return;
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const result = await gh.overview(cwd, urls.split("\n"));
        if (cancelled) return;
        const live = new Map<string, RightPanelPullRequestSummary>();
        for (const row of result) {
          live.set(prIdentity(row.url), { ...row, state: normalizePrState(row.state, row.draft) });
        }
        setSnapshot((prev) => ({ key, links: prev?.key === key ? prev.links : [], live }));
      } catch {
        // Keep known titles during an outage, but let a newly reported
        // merge supersede a cached open status.
        if (!cancelled) setSnapshot((prev) => prev?.key === key ? { ...prev, stale: true } : prev);
      } finally {
        pending = false;
      }
    };
    const initial = window.setTimeout(refresh, 300);
    const interval = window.setInterval(refresh, 120_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key, sessionId, cwd, urls, refreshKey]);

  return rows.map((row) => {
    const live = row.url && current?.live.get(prIdentity(row.url));
    if (!live || live.number !== row.number) return row;
    const state = current?.stale && row.state === "merged" ? row.state : live.state;
    return { ...row, title: live.title || row.title, state };
  });
}
