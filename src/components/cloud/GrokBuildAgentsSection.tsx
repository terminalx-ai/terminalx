import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, Plus, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Notice, Row, Rows, Section } from "@/components/ui/page";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { api, type GrokBuildAgent, type GrokBuildProviderSummary } from "@/lib/api";
import { relativeTime } from "@/lib/time";
import {
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  isGrokBuildActiveStatus,
  isSafeHttpsUrl,
} from "@terminalx/portable/grokBuild";
import { GrokBuildLaunchDialog } from "./GrokBuildLaunchDialog";
import { GrokBuildAgentDetailDialog, GrokBuildStatusWord } from "./GrokBuildAgentDetailDialog";

/**
 * The Grok Build agents on the Cloud VMs page, below the VMs of the organization.
 * Shown when the account service advertises `cloud.agents.grok-build.v1`.
 */
export function GrokBuildAgentsSection(props: SectionProps) {
  // Nothing of one organization is kept, or arrives late, under another: its agents, its choices and its open agent.
  return <OrganizationAgents key={props.organizationId ?? ""} {...props} />;
}

interface SectionProps {
  organizationId: string | null;
  enabled: boolean;
  onOpenComputeSettings?: () => void;
}

function OrganizationAgents({ organizationId, enabled, onOpenComputeSettings }: SectionProps) {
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

  const settle = connected ? (
    <Button size="sm" variant="secondary" onClick={() => setLaunchOpen(true)} data-testid="grok-build-open-launch"><Plus />New agent</Button>
  ) : provider && onOpenComputeSettings && (
    <Button size="sm" variant="secondary" onClick={onOpenComputeSettings} data-testid="grok-build-connect-cta">{needsAttention ? "Fix the key" : "Connect Grok Build"}</Button>
  );

  return (
    <Section
      title="Grok Build agents"
      note="Each works on one task on its own Ubuntu, Windows or macOS VM, billed by Grok Build."
      data-testid="grok-build-agents-section"
      actions={<>
        <Button variant="ghost" size="icon-sm" aria-label="Refresh Grok Build agents" busy={loading} onClick={() => void load()}><RefreshCw /></Button>
        {settle}
      </>}
    >
      <div className="flex min-w-0 flex-col gap-2">
        {error && (
          <Notice tone="failed" title="Grok Build agents could not be updated" action={<Button size="sm" variant="secondary" busy={loading} onClick={() => void load()}>Try again</Button>}>
            {error}
          </Notice>
        )}

        {!provider ? (
          loading && <div role="status" aria-label="Loading Grok Build agents"><SkeletonRows rows={2} /></div>
        ) : !connected ? (
          <p className="text-body text-muted-foreground" data-testid="grok-build-not-connected">
            {needsAttention
              ? "The organization's Grok Build key no longer works. Check or replace it in Settings → Organizations → Compute."
              : "Connect a Grok Build key in Settings → Organizations → Compute to start agents here."}
          </p>
        ) : agents.length === 0 ? (
          !loading && !error && (
            <p className="text-body text-muted-foreground" data-testid="grok-build-empty">
              None yet. Start one to build, test or record an app on a system this computer does not have.
            </p>
          )
        ) : (
          <Rows label="Grok Build agents" data-testid="grok-build-agents-list">
            {agents.map((agent) => {
              const name = agent.name || grokBuildRepoShortName(agent.repository);
              const branch = agent.pushedBranch || agent.branch;
              return (
                <Row
                  key={agent.id}
                  data-testid={`grok-build-agent-row-${agent.id}`}
                  title={name}
                  note={<>{grokBuildPlatformLabel(agent.platform)} · {grokBuildRepoShortName(agent.repository)}{branch && <> · <span className="font-mono">{branch}</span></>}</>}
                  state={<GrokBuildStatusWord status={agent.status} />}
                  meta={relativeTime(new Date(agent.updatedAt).toISOString())}
                  onOpen={() => setSelectedAgent(agent)}
                  actions={(isSafeHttpsUrl(agent.prUrl) || isSafeHttpsUrl(agent.webUrl)) && <>
                    {isSafeHttpsUrl(agent.prUrl) && <Button size="xs" variant="ghost" aria-label={`Open the pull request of ${name}`} onClick={() => void openUrl(agent.prUrl!)}>Pull request<ExternalLink /></Button>}
                    {isSafeHttpsUrl(agent.webUrl) && <Button size="xs" variant="ghost" aria-label={`Open the desktop of ${name}`} onClick={() => void openUrl(agent.webUrl)}>Desktop<ExternalLink /></Button>}
                  </>}
                />
              );
            })}
          </Rows>
        )}
      </div>

      <GrokBuildLaunchDialog
        open={launchOpen}
        onOpenChange={setLaunchOpen}
        organizationId={organizationId}
        platforms={provider?.platforms}
        onUncertain={() => void load()}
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
    </Section>
  );
}
