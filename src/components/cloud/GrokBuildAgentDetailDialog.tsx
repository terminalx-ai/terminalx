import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Archive, Cloud, Download, ExternalLink, GitBranch, Monitor, RefreshCw, Send, Square } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { confirmInApp } from "@/lib/confirm";
import {
  api,
  type GrokBuildAgent,
  type GrokBuildArtifact,
  type GrokBuildRun,
  type GrokBuildStreamPayload,
} from "@/lib/api";
import {
  describeGrokBuildSseFrame,
  formatArtifactBytes,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  grokBuildStatusLabel,
  grokBuildStatusTone,
  isGrokBuildActiveStatus,
  isSafeHttpsUrl,
} from "@terminalx/portable/grokBuild";

interface StreamLine {
  id: string;
  kind: string;
  text: string;
}

const TONE_BADGE: Record<string, string> = {
  working: "border-info/30 bg-info/10 text-info",
  done: "border-add/30 bg-add/10 text-add",
  attention: "border-destructive/30 bg-destructive/10 text-destructive",
  stopped: "border-hairline bg-well text-muted-foreground",
};

export function GrokBuildAgentDetailDialog({
  agent: initialAgent,
  organizationId,
  open,
  onOpenChange,
  onUpdated,
}: {
  agent: GrokBuildAgent | null;
  organizationId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated?: (agent: GrokBuildAgent) => void;
}) {
  const [agent, setAgent] = useState<GrokBuildAgent | null>(initialAgent);
  const [latestRun, setLatestRun] = useState<GrokBuildRun | null>(null);
  const [runs, setRuns] = useState<GrokBuildRun[]>([]);
  const [artifacts, setArtifacts] = useState<GrokBuildArtifact[]>([]);
  const [streamLines, setStreamLines] = useState<StreamLine[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"followup" | "cancel" | "archive" | "download" | null>(null);
  const [followUp, setFollowUp] = useState("");
  const [error, setError] = useState<string | null>(null);
  const streamIdRef = useRef<string | null>(null);
  const lastEventIdRef = useRef<string | null>(null);
  const reqEpochRef = useRef(0);
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;

  const initialAgentId = initialAgent?.id ?? null;

  useEffect(() => {
    reqEpochRef.current += 1;
    setAgent(initialAgent);
    setLatestRun(null);
    setRuns([]);
    setArtifacts([]);
    setStreamLines([]);
    setError(null);
    lastEventIdRef.current = null;
  }, [initialAgentId, open]);

  const stopActiveStream = useCallback(() => {
    const current = streamIdRef.current;
    streamIdRef.current = null;
    setStreaming(false);
    if (current) {
      void api.grokBuildStreamStop(current).catch(() => undefined);
    }
  }, []);

  const refreshDetail = useCallback(async () => {
    if (!open || !initialAgentId) return;
    const epoch = ++reqEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const [detail, runsRes, artifactsRes] = await Promise.all([
        api.grokBuildGetAgent(initialAgentId, organizationId),
        api.grokBuildListRuns(initialAgentId, null, organizationId).catch(() => ({ runs: [] })),
        api.grokBuildListArtifacts(initialAgentId, organizationId).catch(() => ({ artifacts: [] })),
      ]);
      if (epoch !== reqEpochRef.current) return;
      setAgent(detail.agent);
      setLatestRun(detail.latestRun ?? null);
      setRuns(runsRes.runs);
      setArtifacts(artifactsRes.artifacts);
      onUpdatedRef.current?.(detail.agent);
    } catch (failure) {
      if (epoch !== reqEpochRef.current) return;
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      if (epoch === reqEpochRef.current) setLoading(false);
    }
  }, [open, initialAgentId, organizationId]);

  useEffect(() => {
    if (!open || !initialAgentId) return;
    void refreshDetail();
    return () => {
      reqEpochRef.current += 1;
      stopActiveStream();
    };
  }, [open, initialAgentId, refreshDetail, stopActiveStream]);

  // Subscribe to SSE stream whenever the latest run is active.
  const activeRunId = agent && isGrokBuildActiveStatus(agent.status) ? agent.latestRunId : null;
  useEffect(() => {
    if (!open || !agent || !activeRunId) {
      stopActiveStream();
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const start = async () => {
      const clientStreamId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `gb-stream-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      // Set the expected stream id before subscribing and starting so early
      // SSE frames, immediate HTTP errors, or fast done events are never dropped.
      streamIdRef.current = clientStreamId;
      try {
        unlisten = await listen<GrokBuildStreamPayload>("grok_build_stream", (ev) => {
          const payload = ev.payload;
          if (
            !payload ||
            (payload.streamId !== clientStreamId && payload.streamId !== streamIdRef.current)
          ) {
            return;
          }
          if (payload.eventId) lastEventIdRef.current = payload.eventId;
          if (payload.error) {
            setError(grokBuildErrorMessage(payload.error.code, { retryAfterSeconds: payload.error.retryAfterSeconds }));
          }
          if (payload.event || payload.data) {
            let parsed: unknown = payload.data ?? "";
            if (payload.data) {
              try {
                parsed = JSON.parse(payload.data);
              } catch {
                parsed = payload.data;
              }
            }
            const described = describeGrokBuildSseFrame({
              id: payload.eventId ?? null,
              event: payload.event ?? "message",
              data: payload.data ?? "",
              parsed,
            });
            if (described) {
              setStreamLines((prev) => [
                ...prev.slice(-199),
                { id: `${Date.now()}-${prev.length}`, kind: described.kind, text: described.text },
              ]);
            }
          }
          if (payload.done) {
            streamIdRef.current = null;
            setStreaming(false);
            void refreshDetail();
          }
        });
        if (cancelled) {
          unlisten?.();
          if (streamIdRef.current === clientStreamId) streamIdRef.current = null;
          return;
        }
        setStreaming(true);
        const streamId = await api.grokBuildStreamStart(agent.id, activeRunId, {
          lastEventId: lastEventIdRef.current,
          orgId: organizationId,
          streamId: clientStreamId,
        });
        if (cancelled) {
          void api.grokBuildStreamStop(streamId).catch(() => undefined);
          return;
        }
        if (streamIdRef.current === clientStreamId) {
          streamIdRef.current = streamId;
        }
      } catch {
        if (streamIdRef.current === clientStreamId) streamIdRef.current = null;
        setStreaming(false);
      }
    };

    void start();
    return () => {
      cancelled = true;
      unlisten?.();
      stopActiveStream();
    };
  }, [open, agent?.id, activeRunId, organizationId, stopActiveStream, refreshDetail]);

  if (!agent) return null;

  const active = isGrokBuildActiveStatus(agent.status);
  const archived = agent.status === "archived";
  const tone = grokBuildStatusTone(agent.status);

  const handleFollowUp = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = followUp.trim();
    if (!text || busy) return;
    setBusy("followup");
    setError(null);
    try {
      const res = await api.grokBuildSendFollowUp(agent.id, { prompt: text }, organizationId);
      setAgent(res.agent);
      setLatestRun(res.run);
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setFollowUp("");
      onUpdatedRef.current?.(res.agent);
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy("cancel");
    setError(null);
    try {
      const res = await api.grokBuildCancelAgent(agent.id, organizationId);
      setAgent(res.agent);
      if (res.run) setLatestRun(res.run);
      stopActiveStream();
      onUpdatedRef.current?.(res.agent);
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      setBusy(null);
    }
  };

  const handleArchive = async () => {
    if (busy) return;
    const confirmed = await confirmInApp({
      title: "Archive this Grok Build agent?",
      body: "Archived agents can no longer receive follow-up runs.",
      action: "Archive",
      destructive: true,
    });
    if (!confirmed) return;
    setBusy("archive");
    setError(null);
    try {
      const res = await api.grokBuildArchiveAgent(agent.id, organizationId);
      setAgent(res.agent);
      stopActiveStream();
      onUpdatedRef.current?.(res.agent);
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadArtifact = async (path: string) => {
    if (busy) return;
    setBusy("download");
    setError(null);
    try {
      const res = await api.grokBuildDownloadArtifact(agent.id, path, organizationId);
      if (!isSafeHttpsUrl(res.url)) {
        setError(grokBuildErrorMessage("cloud_provider_invalid_response"));
        return;
      }
      await openUrl(res.url);
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col gap-3" data-testid="grok-build-detail-dialog">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 text-sm">
            <Cloud className="size-4 text-accent" />
            <span className="min-w-0 truncate">{agent.name || grokBuildRepoShortName(agent.repository)}</span>
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${TONE_BADGE[tone]}`} data-testid="grok-build-detail-status">
              {grokBuildStatusLabel(agent.status)}
            </span>
            <span className="inline-flex items-center rounded-md border border-hairline bg-well px-2 py-0.5 text-2xs font-medium text-foreground">
              {grokBuildPlatformLabel(agent.platform)}
            </span>
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2 text-xs">
            <span>{grokBuildRepoShortName(agent.repository)}</span>
            {(agent.pushedBranch || agent.branch) && (
              <span className="inline-flex items-center gap-1 font-mono text-2xs text-faint">
                <GitBranch className="size-3" />
                {agent.pushedBranch || agent.branch}
              </span>
            )}
            {agent.model && <span className="text-2xs text-faint">Model: {agent.model}</span>}
          </DialogDescription>
        </DialogHeader>

        {/* Action bar */}
        <div className="flex flex-wrap items-center gap-2 border-y border-hairline py-2">
          {isSafeHttpsUrl(agent.webUrl) && (
            <Button
              size="sm"
              variant="accent"
              onClick={() => void openUrl(agent.webUrl)}
              data-testid="grok-build-open-desktop"
            >
              <Monitor />
              Open Cloud Desktop
            </Button>
          )}
          {isSafeHttpsUrl(agent.prUrl) && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void openUrl(agent.prUrl!)}
              data-testid="grok-build-open-pr"
            >
              <ExternalLink />
              Open PR
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void refreshDetail()}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
          {agent.canManage && active && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void handleCancel()} data-testid="grok-build-cancel-run">
              {busy === "cancel" ? <ProcessingMark size="icon" tone="current" decorative /> : <Square />}
              Cancel run
            </Button>
          )}
          {agent.canManage && !archived && (
            <Button size="sm" variant="ghost" className="ml-auto text-muted-foreground" disabled={busy !== null} onClick={() => void handleArchive()} data-testid="grok-build-archive-agent">
              <Archive />
              Archive
            </Button>
          )}
        </div>

        {error && (
          <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
            {error}
          </p>
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          {/* Live event stream / latest run result */}
          <div className="rounded-lg border border-hairline bg-well/50 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                {streaming ? "Live stream" : "Latest output"}
              </span>
              {streaming && (
                <span className="inline-flex items-center gap-1.5 text-2xs text-info">
                  <ProcessingMark size="icon" tone="current" decorative />
                  Streaming events
                </span>
              )}
            </div>
            {streamLines.length > 0 ? (
              <div className="flex max-h-48 flex-col gap-1 overflow-y-auto font-mono text-2xs text-foreground" data-testid="grok-build-stream-log">
                {streamLines.map((line) => (
                  <div key={line.id} className={line.kind === "thinking" ? "text-faint" : line.kind === "error" ? "text-destructive" : "text-foreground"}>
                    {line.text}
                  </div>
                ))}
              </div>
            ) : latestRun?.result ? (
              <p className="whitespace-pre-wrap text-xs text-foreground" data-testid="grok-build-run-result">
                {latestRun.result}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {active ? "Waiting for events from the cloud VM…" : "No text summary recorded for this run."}
              </p>
            )}
          </div>

          {/* Artifacts (videos, screenshots, logs) */}
          <div className="rounded-lg border border-hairline bg-card p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">Artifacts ({artifacts.length})</span>
              <span className="text-2xs text-faint">Recordings, screenshots, and logs</span>
            </div>
            {artifacts.length === 0 ? (
              <p className="text-xs text-muted-foreground">No artifacts uploaded yet.</p>
            ) : (
              <ul className="flex flex-col gap-1.5" data-testid="grok-build-artifacts-list">
                {artifacts.map((artifact) => (
                  <li key={artifact.path} className="flex items-center justify-between gap-2 rounded-md border border-hairline bg-well/40 px-2.5 py-1.5">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs text-foreground">{artifact.path}</div>
                      <div className="text-2xs text-faint">{formatArtifactBytes(artifact.sizeBytes)}</div>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy === "download"}
                      onClick={() => void handleDownloadArtifact(artifact.path)}
                    >
                      <Download />
                      Open
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Runs history */}
          {runs.length > 0 && (
            <div className="rounded-lg border border-hairline bg-card p-3">
              <div className="mb-2 text-xs font-medium text-foreground">Runs ({runs.length})</div>
              <ul className="flex flex-col gap-1.5">
                {runs.map((run) => (
                  <li key={run.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-2xs text-muted-foreground">{run.id}</span>
                    <span className="text-2xs font-medium text-foreground">{grokBuildStatusLabel(run.status)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Follow-up composer */}
        {agent.canManage && !archived && (
          <form className="flex items-center gap-2 border-t border-hairline pt-2.5" onSubmit={(e) => void handleFollowUp(e)}>
            <input
              type="text"
              value={followUp}
              disabled={active || busy !== null}
              onChange={(e) => setFollowUp(e.target.value)}
              placeholder={active ? "Wait for the current run to finish before sending a follow-up…" : "Send a follow-up instruction to this VM…"}
              className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
              data-testid="grok-build-followup-input"
            />
            <Button
              type="submit"
              size="sm"
              variant="accent"
              disabled={active || !followUp.trim() || busy !== null}
              data-testid="grok-build-followup-submit"
            >
              {busy === "followup" ? <ProcessingMark size="icon" tone="current" decorative /> : <Send />}
              Send
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
