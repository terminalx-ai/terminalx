import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Archive, EllipsisVertical, ExternalLink, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Notice, Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import { cn } from "@/lib/cn";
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

const TONE: Record<ReturnType<typeof grokBuildStatusTone>, Tone> = { working: "working", done: "done", attention: "failed", stopped: "neutral" };

/** Where an agent or one of its runs stands. */
export function GrokBuildStatusWord({ status }: { status: string }) {
  return <StateWord tone={TONE[grokBuildStatusTone(status)]} live={isGrokBuildActiveStatus(status)}>{grokBuildStatusLabel(status)}</StateWord>;
}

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
      title: "Archive this agent?",
      body: "It can no longer be given follow-ups. Its result and artifacts stay.",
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

  const branch = agent.pushedBranch || agent.branch;
  const canArchive = agent.canManage && !archived;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent layout="pinned" width="max-w-2xl" className="@container/page max-h-[min(48rem,calc(100dvh-2rem))]" data-testid="grok-build-detail-dialog">
        <DialogHeader>
          <DialogTitle>{agent.name || grokBuildRepoShortName(agent.repository)}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
            <span data-testid="grok-build-detail-status"><GrokBuildStatusWord status={agent.status} /></span>
            <span>{grokBuildPlatformLabel(agent.platform)}</span>
            <span className="[overflow-wrap:anywhere]">{grokBuildRepoShortName(agent.repository)}</span>
            {branch && <span className="font-mono [overflow-wrap:anywhere]">{branch}</span>}
            {agent.model && <span>{agent.model}</span>}
          </DialogDescription>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {isSafeHttpsUrl(agent.webUrl) && (
              <Button size="sm" variant="secondary" onClick={() => void openUrl(agent.webUrl)} data-testid="grok-build-open-desktop">Open desktop<ExternalLink /></Button>
            )}
            {isSafeHttpsUrl(agent.prUrl) && (
              <Button size="sm" variant="secondary" onClick={() => void openUrl(agent.prUrl!)} data-testid="grok-build-open-pr">Open pull request<ExternalLink /></Button>
            )}
            {agent.canManage && active && (
              <Button size="sm" variant="ghost" busy={busy === "cancel"} disabled={busy !== null} onClick={() => void handleCancel()} data-testid="grok-build-cancel-run">Cancel run</Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label="More for this agent" busy={loading || busy === "archive"}><EllipsisVertical /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem disabled={loading} onSelect={() => void refreshDetail()}><RefreshCw />Refresh</DropdownMenuItem>
                {canArchive && <DropdownMenuItem disabled={busy !== null} onSelect={() => void handleArchive()} data-testid="grok-build-archive-agent"><Archive />Archive…</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </DialogHeader>

        <DialogScrollArea aria-label="What the agent did" className="flex-1">
          <div className="flex min-w-0 flex-col gap-6 pb-1">
            {error && <Notice tone="failed">{error}</Notice>}

            <Section title={streaming ? "Happening now" : "Result"}>
              {streamLines.length > 0 ? (
                <div className="flex max-h-56 flex-col gap-1 overflow-y-auto rounded-lg bg-well p-3 font-mono text-code scrollbar-thin" data-testid="grok-build-stream-log">
                  {streamLines.map((line) => (
                    <div key={line.id} className={cn("[overflow-wrap:anywhere]", line.kind === "thinking" ? "text-muted-foreground" : line.kind === "error" ? "text-destructive" : "text-foreground")}>
                      {line.text}
                    </div>
                  ))}
                </div>
              ) : latestRun?.result ? (
                <p className="max-w-[64ch] whitespace-pre-wrap text-body text-foreground [overflow-wrap:anywhere]" data-testid="grok-build-run-result">{latestRun.result}</p>
              ) : (
                <p className="text-body text-muted-foreground">
                  {active ? "Waiting for the first word from the VM…" : loading ? "Loading the last run…" : "The agent left no summary of this run."}
                </p>
              )}
            </Section>

            <Section title="Artifacts" count={artifacts.length || undefined}>
              {artifacts.length === 0 ? (
                <p className="text-body text-muted-foreground">Recordings, screenshots and logs the agent saves appear here.</p>
              ) : (
                <Rows label="Artifacts" data-testid="grok-build-artifacts-list">
                  {artifacts.map((artifact) => (
                    <Row
                      key={artifact.path}
                      title={<span title={artifact.path}>{artifact.path}</span>}
                      meta={formatArtifactBytes(artifact.sizeBytes)}
                      keepActions
                      actions={<Button size="xs" variant="ghost" aria-label={`Open ${artifact.path}`} disabled={busy === "download"} onClick={() => void handleDownloadArtifact(artifact.path)}>Open<ExternalLink /></Button>}
                    />
                  ))}
                </Rows>
              )}
            </Section>

            {runs.length > 0 && (
              <Section fold title="Runs" count={runs.length}>
                <Rows label="Runs">
                  {runs.map((run) => (
                    <Row
                      key={run.id}
                      title={<span className="font-mono text-code font-normal" title={run.id}>{run.id}</span>}
                      state={<GrokBuildStatusWord status={run.status} />}
                    />
                  ))}
                </Rows>
              </Section>
            )}
          </div>
        </DialogScrollArea>

        {canArchive && (
          <form className="mt-4 flex shrink-0 flex-col gap-1.5" onSubmit={(e) => void handleFollowUp(e)}>
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="Follow-up"
                value={followUp}
                disabled={active || busy !== null}
                onChange={(e) => setFollowUp(e.target.value)}
                placeholder="What should it do next?"
                className="tx-field h-9 min-w-0 flex-1 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="grok-build-followup-input"
              />
              <Button type="submit" variant="accent" busy={busy === "followup"} disabled={active || !followUp.trim() || busy !== null} data-testid="grok-build-followup-submit">Send</Button>
            </div>
            {active && <p className="text-support text-muted-foreground">You can send a follow-up when this run has finished.</p>}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
