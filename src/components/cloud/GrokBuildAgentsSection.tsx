import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Cloud, ExternalLink, GitBranch, Monitor, Plus, RefreshCw, Settings2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { api, type GrokBuildAgent, type GrokBuildProviderSummary } from "@/lib/api";
import { relativeTime } from "@/lib/time";
import {
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  grokBuildStatusLabel,
  grokBuildStatusTone,
  isGrokBuildActiveStatus,
  isSafeHttpsUrl,
} from "@terminalx/portable/grokBuild";
import { GrokBuildLaunchDialog } from "./GrokBuildLaunchDialog";
import { GrokBuildAgentDetailDialog } from "./GrokBuildAgentDetailDialog";

const STATUS_DOT: Record<string, string> = {
  working: "bg-info",
  done: "bg-add",
  attention: "bg-destructive",
  stopped: "bg-faint",
};

/**
 * Cloud VMs section for Grok Build Cloud Agents (macOS, Windows, and Ubuntu).
 * Shown when the account service advertises `cloud.agents.grok-build.v1`.
 */
export function GrokBuildAgentsSection({
  organizationId,
  enabled,
  onOpenComputeSettings,
}: {
  organizationId: string | null;
  enabled: boolean;
  onOpenComputeSettings?: () => void;
}) {
  const [provider, setProvider] = useState<GrokBuildProviderSummary | null>(null);
  const [agents, setAgents] = useState<GrokBuildAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState<GrokBuildAgent | null>(null);

  const load = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError(null);
    try {
      const summary = await api.grokBuildProvider(organizationId);
      setProvider(summary);
      if (summary.availability === "available") {
        const listed = await api.grokBuildListAgents({ limit: 25 }, organizationId);
        setAgents(listed.agents);
      } else {
        setAgents([]);
      }
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      setError(grokBuildErrorMessage(typeof record.code === "string" ? record.code : null));
    } finally {
      setLoading(false);
    }
  }, [enabled, organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll gently while any Grok Build agent is active so status and PR links stay fresh.
  const hasActive = agents.some((a) => isGrokBuildActiveStatus(a.status));
  useEffect(() => {
    if (!enabled || !hasActive) return;
    const timer = window.setInterval(() => {
      void api
        .grokBuildListAgents({ limit: 25 }, organizationId)
        .then((res) => setAgents(res.agents))
        .catch(() => undefined);
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [enabled, hasActive, organizationId]);

  if (!enabled) return null;

  const connected = provider?.availability === "available";
  const needsAttention = provider?.availability === "attention-required";

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border border-hairline bg-card p-4"
      aria-label="Grok Build Cloud Agents"
      data-testid="grok-build-agents-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cloud className="size-4 text-accent" />
          <h2 className="text-xs font-semibold text-foreground">Grok Build Cloud Agents</h2>
          <span className="rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
            Ubuntu · Windows · macOS
          </span>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon-xs" aria-label="Refresh Grok Build agents" disabled={loading} onClick={() => void load()}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
          </Button>
          {connected ? (
            <Button size="sm" variant="accent" onClick={() => setLaunchOpen(true)} data-testid="grok-build-open-launch">
              <Plus />
              Launch Grok Build
            </Button>
          ) : (
            onOpenComputeSettings && (
              <Button size="sm" variant="outline" onClick={onOpenComputeSettings} data-testid="grok-build-connect-cta">
                <Settings2 />
                {needsAttention ? "Fix API key" : "Connect Grok Build"}
              </Button>
            )
          )}
        </div>
      </div>

      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}

      {!connected && !loading ? (
        <p className="text-xs text-muted-foreground" data-testid="grok-build-not-connected">
          {needsAttention
            ? "The organization's Grok Build API key needs attention. Revalidate or replace it in Organization settings → Cloud compute."
            : "Connect a Grok Build Cloud Agents API key in Organization settings → Cloud compute to launch tasks on Ubuntu, Windows, and macOS VMs."}
        </p>
      ) : agents.length === 0 && !loading ? (
        <p className="text-xs text-muted-foreground" data-testid="grok-build-empty">
          No Grok Build cloud agents yet. Launch one on Ubuntu, Windows, or macOS to run builds, tests, or end-to-end recordings in the cloud.
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="grok-build-agents-list">
          {agents.map((agent) => {
            const tone = grokBuildStatusTone(agent.status);
            return (
              <li
                key={agent.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-background/60 px-3 py-2.5 transition-colors hover:border-foreground/20"
                data-testid={`grok-build-agent-row-${agent.id}`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedAgent(agent)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span className={`size-2 shrink-0 rounded-full ${STATUS_DOT[tone] ?? "bg-faint"}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {agent.name || grokBuildRepoShortName(agent.repository)}
                      </span>
                      <span className="rounded border border-hairline bg-well px-1.5 py-0.5 text-2xs font-medium text-foreground">
                        {grokBuildPlatformLabel(agent.platform)}
                      </span>
                      <span className="text-2xs text-muted-foreground">{grokBuildStatusLabel(agent.status)}</span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-faint">
                      <span>{grokBuildRepoShortName(agent.repository)}</span>
                      {(agent.pushedBranch || agent.branch) && (
                        <span className="inline-flex items-center gap-1 font-mono">
                          <GitBranch className="size-3" />
                          {agent.pushedBranch || agent.branch}
                        </span>
                      )}
                      <span>{relativeTime(new Date(agent.updatedAt).toISOString())}</span>
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  {isSafeHttpsUrl(agent.prUrl) && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void openUrl(agent.prUrl!)}
                      aria-label="Open pull request"
                    >
                      <ExternalLink />
                      PR
                    </Button>
                  )}
                  {isSafeHttpsUrl(agent.webUrl) && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void openUrl(agent.webUrl)}
                      aria-label="Open Cloud Desktop"
                    >
                      <Monitor />
                      Desktop
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <GrokBuildLaunchDialog
        open={launchOpen}
        onOpenChange={setLaunchOpen}
        organizationId={organizationId}
        platforms={provider?.platforms}
        onLaunched={({ agent }) => {
          setAgents((prev) => [agent, ...prev.filter((item) => item.id !== agent.id)]);
          setSelectedAgent(agent);
        }}
      />

      <GrokBuildAgentDetailDialog
        agent={selectedAgent}
        organizationId={organizationId}
        open={Boolean(selectedAgent)}
        onOpenChange={(next) => {
          if (!next) setSelectedAgent(null);
        }}
        onUpdated={(updated) => {
          setAgents((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
          setSelectedAgent((prev) => (prev?.id === updated.id ? updated : prev));
        }}
      />
    </section>
  );
}
