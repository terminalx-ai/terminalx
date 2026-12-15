import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, CircleAlert, CircleOff, Copy, KeyRound, Plug, RefreshCw, SquareTerminal } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { mcp as mcpApi, type McpServerInfo, type McpServerState, type McpStatusSnapshot } from "@/lib/api";
import { scheduleIdle } from "@/lib/idle";
import { fetchMcpStatus, isMcpStatusFresh, peekMcpStatus, storeMcpStatus, subscribeMcpStatusInvalidation } from "@/lib/startupCache";
import { McpServerBadge } from "./mcpIcons";

function formatClock(iso?: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function stateLabel(state: McpServerState): string {
  switch (state) {
    case "connected":
      return "Connected";
    case "error":
      return "Error";
    case "needs_auth":
      return "Needs auth";
    case "pending":
      return "Pending";
    case "disabled":
      return "Disabled";
  }
}

export function summaryLine(servers: readonly McpServerInfo[]): string {
  if (!servers.length) return "No MCP servers configured";
  const counts = { connected: 0, error: 0, needs_auth: 0, pending: 0, disabled: 0 };
  for (const s of servers) counts[s.state]++;
  const parts: string[] = [];
  if (counts.connected) parts.push(`${counts.connected} connected`);
  if (counts.error) parts.push(`${counts.error} ${counts.error === 1 ? "error" : "errors"}`);
  if (counts.needs_auth) parts.push(`${counts.needs_auth} ${counts.needs_auth === 1 ? "needs auth" : "need auth"}`);
  if (counts.pending) parts.push(`${counts.pending} pending`);
  if (counts.disabled) parts.push(`${counts.disabled} off`);
  return parts.join(" · ");
}

function StateIcon({ state, className }: { state: McpServerState; className?: string }) {
  switch (state) {
    case "connected":
      return <Check aria-hidden className={cn("size-3.5 shrink-0 text-add", className)} />;
    case "error":
      return <CircleAlert aria-hidden className={cn("size-3.5 shrink-0 text-destructive", className)} />;
    case "needs_auth":
      return <KeyRound aria-hidden className={cn("size-3.5 shrink-0 text-warning", className)} />;
    case "pending":
      return <ProcessingMark decorative className={cn("shrink-0", className)} />;
    case "disabled":
      return <CircleOff aria-hidden className={cn("size-3.5 shrink-0 text-faint", className)} />;
  }
}

function stateTone(state: McpServerState): string {
  switch (state) {
    case "connected":
      return "text-add";
    case "error":
      return "text-destructive";
    case "needs_auth":
      return "text-warning";
    case "pending":
      return "text-muted-foreground";
    case "disabled":
      return "text-faint";
  }
}

/**
 * Composer MCP button, popover (`03.09`) and server details dialog (`03.16`)
 * for workspace MCP status (PRO-224).
 */
export function McpStatusControl({
  cwd,
  harness,
  onSignIn,
  disabled = false,
  fetchStatus = mcpApi.status,
}: {
  cwd: string;
  harness: string;
  /** Switches the tab to terminal view and types `/mcp`. */
  onSignIn?: () => void | Promise<void>;
  disabled?: boolean;
  /** Overridable probe fetcher for tests. */
  fetchStatus?: (cwd: string, harness: string, refresh?: boolean) => Promise<McpStatusSnapshot>;
}) {
  const customFetcher = fetchStatus !== mcpApi.status;
  const [snapshot, setSnapshot] = useState<McpStatusSnapshot | null>(() =>
    !customFetcher && cwd ? peekMcpStatus(cwd, harness) : null,
  );
  const [loading, setLoading] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [selectedServer, setSelectedServer] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      if (!cwd || (harness !== "claude" && harness !== "codex")) return;
      setLoading(true);
      try {
        const next = await fetchMcpStatus(cwd, harness, refresh, fetchStatus);
        if (!customFetcher) storeMcpStatus(cwd, harness, next);
        setSnapshot(next);
      } catch (error) {
        setSnapshot({
          harness,
          cwd,
          servers: [],
          checkedAt: new Date().toISOString(),
          source: harness === "codex" ? "codex mcp list" : "claude mcp list",
          probeError: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setLoading(false);
      }
    },
    [cwd, harness, fetchStatus, customFetcher],
  );

  useEffect(() => {
    if (!cwd || (harness !== "claude" && harness !== "codex")) return;
    if (customFetcher) {
      void load(false);
      return;
    }
    const cached = peekMcpStatus(cwd, harness);
    if (cached) setSnapshot(cached);
    if (isMcpStatusFresh(cwd, harness)) return;
    // Defer non-critical MCP probe until after first chat paint so it never contends with initial turn boot.
    return scheduleIdle(() => {
      void load(false);
    }, 150);
  }, [cwd, harness, customFetcher, load]);

  // Servers added, removed, turned off or signed in to in Settings: the shown status is stale, so ask again.
  useEffect(() => {
    if (!cwd || (harness !== "claude" && harness !== "codex")) return;
    return subscribeMcpStatusInvalidation(() => void load(true));
  }, [cwd, harness, load]);

  useEffect(() => {
    if (!copiedKey) return;
    const id = window.setTimeout(() => setCopiedKey(null), 1500);
    return () => window.clearTimeout(id);
  }, [copiedKey]);

  const servers = snapshot?.servers ?? [];
  const errorCount = useMemo(() => servers.filter((s) => s.state === "error").length, [servers]);
  const authCount = useMemo(() => servers.filter((s) => s.state === "needs_auth").length, [servers]);
  const hasError = errorCount > 0 || !!snapshot?.probeError;
  const hasAttention = hasError || authCount > 0;
  const checkedClock = formatClock(snapshot?.checkedAt);
  const summary = useMemo(() => summaryLine(servers), [servers]);

  const handleSignIn = useCallback(() => {
    setPopoverOpen(false);
    setDetailsOpen(false);
    if (onSignIn) void onSignIn();
  }, [onSignIn]);

  const openDetails = (serverName: string | null) => {
    setSelectedServer(serverName);
    setPopoverOpen(false);
    setDetailsOpen(true);
  };

  if (harness !== "claude" && harness !== "codex") return null;

  const buttonLabel = snapshot
    ? `MCP servers (${servers.length}${errorCount ? `, ${errorCount} error` : authCount ? `, ${authCount} needs auth` : ""})`
    : "MCP servers";

  const detailServers = selectedServer
    ? servers.filter((s) => s.name === selectedServer)
    : servers;

  return (
    <>
      <Popover
        open={popoverOpen}
        onOpenChange={(open) => {
          setPopoverOpen(open);
          if (open && !customFetcher && (!snapshot || !isMcpStatusFresh(cwd, harness))) void load(false);
        }}
      >
        <WithTooltip label={snapshot ? `MCP servers · ${summary}` : "MCP servers"}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={buttonLabel}
              data-testid="mcp-status-button"
              className="relative h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <Plug className="size-3.5 shrink-0" />
              <span className="tabular-nums" data-testid="mcp-server-count">
                {snapshot ? servers.length : "MCP"}
              </span>
              {hasAttention && (
                <span
                  aria-hidden
                  data-testid="mcp-status-dot"
                  data-tone={hasError ? "error" : "warning"}
                  className={cn(
                    "absolute right-1 top-1 size-1.5 rounded-full",
                    hasError ? "bg-destructive" : "bg-warning",
                  )}
                />
              )}
            </Button>
          </PopoverTrigger>
        </WithTooltip>

        <PopoverContent label="MCP servers" align="end" className="w-96 p-0">
          <div className="-mt-3 border-t border-hairline">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <p className="min-w-0 truncate text-xs text-muted-foreground" data-testid="mcp-summary">
                {loading && !snapshot ? "Checking MCP servers…" : summary}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={loading}
                onClick={() => void load(true)}
                data-testid="mcp-refresh"
                className="shrink-0 text-muted-foreground"
              >
                {loading ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
                Refresh
              </Button>
            </div>

            {snapshot?.probeError && (
              <div className="mx-3 mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive" data-testid="mcp-probe-error">
                {snapshot.probeError}
              </div>
            )}

            {servers.length > 0 ? (
              <div className="max-h-72 divide-y divide-hairline overflow-y-auto scrollbar-thin border-t border-hairline">
                {servers.map((server) => (
                  <div
                    key={server.name}
                    className="flex items-center gap-2 px-3 py-2 text-xs hover:bg-veil-raised"
                    data-testid={`mcp-server-row-${server.name}`}
                  >
                    <button
                      type="button"
                      onClick={() => openDetails(server.name)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:underline"
                    >
                      <McpServerBadge name={server.name} builtIn={server.builtIn} />
                      <StateIcon state={server.state} />
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{server.name}</span>
                          {server.builtIn && (
                            <span
                              className="shrink-0 rounded bg-accent/15 px-1 py-0.5 text-3xs font-medium text-accent"
                              data-testid={`mcp-builtin-${server.name}`}
                            >
                              built in
                            </span>
                          )}
                        </span>
                        {server.error && (
                          <span className="block truncate text-2xs text-destructive" title={server.error}>
                            {server.error}
                          </span>
                        )}
                      </span>
                    </button>
                    {server.toolCount != null && (
                      <span className="shrink-0 tabular-nums text-2xs text-faint">
                        {server.toolCount} {server.toolCount === 1 ? "tool" : "tools"}
                      </span>
                    )}
                    <span className={cn("shrink-0 text-2xs font-medium", stateTone(server.state))}>
                      {stateLabel(server.state)}
                    </span>
                    {server.state === "needs_auth" && onSignIn && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={handleSignIn}
                        data-testid={`mcp-signin-${server.name}`}
                      >
                        Sign in
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            ) : !loading && !snapshot?.probeError ? (
              <div className="border-t border-hairline px-3 py-4 text-center text-xs text-muted-foreground">
                No MCP servers configured in this workspace.
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 border-t border-hairline bg-veil-card px-3 py-2 text-2xs text-faint">
              <span className="min-w-0 truncate" data-testid="mcp-checked-at">
                {checkedClock
                  ? `Checked at ${checkedClock} · the running agent can differ`
                  : "Not checked yet · the running agent can differ"}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => openDetails(null)}
                data-testid="mcp-details-button"
                className="shrink-0 text-muted-foreground"
              >
                Details…
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>

      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent width="max-w-lg" data-testid="mcp-details-dialog">
          <div className="flex items-start justify-between gap-3 pr-6">
            <div>
              <DialogTitle className="text-base font-medium">
                {selectedServer ? `MCP server · ${selectedServer}` : "MCP server details"}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-xs text-muted-foreground" data-testid="mcp-details-checked">
                {checkedClock
                  ? `Checked at ${checkedClock} · from ${snapshot?.source ?? `${harness} mcp list`} in this worktree`
                  : `From ${snapshot?.source ?? `${harness} mcp list`} in this worktree`}
              </DialogDescription>
            </div>
            <div className="flex items-center gap-1.5">
              {selectedServer && servers.length > 1 && (
                <Button type="button" size="xs" variant="ghost" onClick={() => setSelectedServer(null)}>
                  All ({servers.length})
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loading}
                onClick={() => void load(true)}
                data-testid="mcp-details-refresh"
              >
                {loading ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
                Refresh
              </Button>
            </div>
          </div>

          <div className="mt-4 max-h-96 space-y-3 overflow-y-auto scrollbar-thin">
            {snapshot?.probeError && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-destructive">Probe failed</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void copyText(snapshot.probeError!).then(() => setCopiedKey("__probe__"))}
                    data-testid="mcp-copy-probe-error"
                  >
                    {copiedKey === "__probe__" ? <Check className="size-3" /> : <Copy className="size-3" />}
                    {copiedKey === "__probe__" ? "Copied" : "Copy error"}
                  </Button>
                </div>
                <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-2xs text-destructive/90">{snapshot.probeError}</pre>
              </div>
            )}

            {detailServers.length === 0 && !snapshot?.probeError && (
              <p className="py-4 text-center text-xs text-muted-foreground">No MCP servers configured in this workspace.</p>
            )}

            {detailServers.map((server) => (
              <div key={server.name} className="rounded-lg border border-hairline bg-card p-3 text-xs" data-testid={`mcp-detail-card-${server.name}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <McpServerBadge name={server.name} builtIn={server.builtIn} />
                  <StateIcon state={server.state} />
                  <span className="font-medium text-foreground">{server.name}</span>
                  {server.builtIn && (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent">
                      built in
                    </span>
                  )}
                  <span className={cn("rounded-md bg-veil-raised px-1.5 py-0.5 text-2xs font-medium", stateTone(server.state))}>
                    {stateLabel(server.state)}
                  </span>
                  {server.transport && (
                    <span className="text-2xs text-faint">{server.transport}</span>
                  )}
                  {server.toolCount != null && (
                    <span className="ml-auto tabular-nums text-2xs text-muted-foreground">
                      {server.toolCount} {server.toolCount === 1 ? "tool" : "tools"}
                    </span>
                  )}
                </div>

                {server.target && (
                  <p className="mt-1.5 truncate font-mono text-2xs text-muted-foreground" title={server.target}>
                    {server.target}
                  </p>
                )}

                {server.error && (
                  <div className="mt-2 rounded-md border border-destructive/25 bg-destructive/10 p-2">
                    <pre className="whitespace-pre-wrap break-words font-mono text-2xs text-destructive" data-testid={`mcp-error-text-${server.name}`}>
                      {server.error}
                    </pre>
                  </div>
                )}

                {(server.error || server.state === "needs_auth" || server.state === "error") && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {onSignIn && (server.state === "needs_auth" || server.state === "error") && (
                      <Button
                        type="button"
                        size="xs"
                        variant={server.state === "needs_auth" ? "accent" : "outline"}
                        onClick={handleSignIn}
                        data-testid={`mcp-details-signin-${server.name}`}
                      >
                        <SquareTerminal className="size-3" />
                        {server.state === "error" ? "Sign in again in terminal view" : "Sign in in terminal view"}
                      </Button>
                    )}
                    {server.error && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void copyText(server.error!).then(() => setCopiedKey(server.name))}
                        data-testid={`mcp-copy-error-${server.name}`}
                      >
                        {copiedKey === server.name ? <Check className="size-3" /> : <Copy className="size-3" />}
                        {copiedKey === server.name ? "Copied" : "Copy error"}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
