import { lazy, Suspense, useCallback, useEffect, useState } from "react";

const BrowserImportDialog = lazy(() => import("@/components/browser/BrowserImportDialog").then((m) => ({ default: m.BrowserImportDialog })));
import { ModelSelectionDialog, type ModelSelectionValue } from "@/components/models/ModelSelectionDialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Row, Rows, StateWord } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { refreshPairedMachines } from "@/lib/machineConnections";
import { DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS, getSidekickSettings, setSidekickSettings, type DualModelLoadoutSettings } from "@/lib/modelLoadouts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { discoverSshConfigHosts, type SafeSshHostEntry } from "@/lib/sshConfigDiscovery";
import { deployMessage, sshConnectAndPair } from "@/lib/sshFleet";

type Pairing = { phase: "pairing" } | { phase: "paired" } | { phase: "error"; message: string };

/** What the four steps leave out: useful to some, needed by nobody to start. */
export function SetupExtras({ agent, onOpenSettings }: { agent: string | null; onOpenSettings?: (tab: "machines") => void }) {
  const prefs = usePrefs();
  const [helper, setHelper] = useState<DualModelLoadoutSettings>(DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [helperError, setHelperError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [imported, setImported] = useState<string | null>(null);
  const [hosts, setHosts] = useState<SafeSshHostEntry[] | null>(null);
  const [pairs, setPairs] = useState<Record<string, Pairing>>({});

  useEffect(() => {
    let live = true;
    getSidekickSettings().then((next) => { if (live && next) setHelper(next); }, () => { /* The default stands. */ });
    discoverSshConfigHosts().then((next) => { if (live) setHosts(next); }, () => { if (live) setHosts([]); });
    return () => { live = false; };
  }, []);

  const model: ModelSelectionValue = { agent, model: (agent && prefs.lastModel[agent]) || null, effort: (agent && prefs.lastEffort[agent]) || null };
  const pickModel = (next: ModelSelectionValue) => {
    const id = next.agent ?? agent;
    if (!id) return;
    const { [id]: _model, ...models } = prefs.lastModel;
    const { [id]: _effort, ...efforts } = prefs.lastEffort;
    setPrefs({
      lastAgent: id,
      lastAgentChosen: true,
      lastModel: next.model ? { ...models, [id]: next.model } : models,
      lastEffort: next.effort ? { ...efforts, [id]: next.effort } : efforts,
    });
  };
  const toggleHelper = async (enabled: boolean) => {
    const before = helper;
    const next = { ...helper, enabled, activeProfileId: helper.activeProfileId ?? (agent === "codex" ? "codex-fast" : "frontier-fast") };
    setHelper(next);
    setSaving(true);
    setHelperError(null);
    try {
      const saved = await setSidekickSettings(next);
      if (saved) setHelper(saved);
    } catch (cause) {
      setHelper(before);
      setHelperError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };
  const pair = useCallback(async (host: SafeSshHostEntry) => {
    const say = (state: Pairing) => setPairs((before) => ({ ...before, [host.alias]: state }));
    say({ phase: "pairing" });
    try {
      const result = await sshConnectAndPair({
        target: host.alias, sshPort: host.port, identityFile: null, configPath: null, version: "latest", launcherId: "desktop-quick-setup",
        localPort: null, ownershipMode: "auto", delivery: { strategy: "downloadWithUploadFallback", downloadUrlTemplate: "" }, trustHostKey: null,
      });
      if (result.machine) {
        void refreshPairedMachines().catch(() => {});
        say({ phase: "paired" });
      } else if (result.fallbackToManualPair) {
        say({ phase: "error", message: result.fallbackReason?.trim() || "This computer has to be paired by hand. Do it in Settings → Updates and devices → Machines and SSH." });
      } else {
        say({ phase: "error", message: deployMessage(result.deploy?.message?.trim() ?? "") || "TerminalX did not answer on that computer. Check that you can reach it over SSH, then try again." });
      }
    } catch (cause) {
      say({ phase: "error", message: errorMessage(cause) });
    }
  }, []);

  return (
    <div className="@container/page">
      <Rows label="More to set up">
        <Row title="Model" note="What new sessions start with" keepActions actions={
          <ModelSelectionDialog label="Model" value={model} onChange={pickModel} allowInherit={false} compact title="Model for new sessions"
            description="The agent, model and effort new sessions start with. You can change it in any session." testId="setup-model-picker" />
        } />
        <Row title="Use a cheaper model for the legwork" note="It searches, reads logs and runs tests; your model does the editing" keepActions actions={
          <Switch aria-label="Use a cheaper model for the legwork" data-testid="setup-sidekick-toggle" checked={helper.enabled} disabled={saving} onCheckedChange={(on) => void toggleHelper(on)} />
        }>
          {helperError ? <p role="alert" className="text-body text-destructive">{helperError}</p> : null}
        </Row>
        <Row title="Browser logins" note={imported ?? "Copy the sites you are signed in to into the built-in browser"} keepActions actions={
          <Button size="sm" variant="secondary" data-testid="setup-import-browser" onClick={() => setImportOpen(true)}>Import…</Button>
        } />
        {hosts?.map((host) => {
          const state = pairs[host.alias];
          return (
            <Row key={host.alias} data-testid={`setup-host-${host.alias}`} title={`Work on ${host.alias}`} keepActions
              note={<span className="font-mono">{host.user ? `${host.user}@` : ""}{host.hostName}{host.port === 22 ? "" : `:${host.port}`}</span>}
              state={state?.phase === "paired" ? <StateWord tone="done">Paired</StateWord> : undefined}
              actions={state?.phase === "paired" ? undefined : (
                <Button size="sm" variant="secondary" data-testid={`setup-pair-${host.alias}`} aria-label={`Pair ${host.alias}`} busy={state?.phase === "pairing"} onClick={() => void pair(host)}>
                  {state?.phase === "error" ? "Try again" : "Pair"}
                </Button>
              )}
            >
              {state?.phase === "error" ? <p role="alert" className="text-body text-destructive">{state.message}</p> : null}
            </Row>
          );
        })}
        {hosts?.length === 0 && onOpenSettings && (
          <Row title="Work on another computer" note="Sessions can run on a computer you reach over SSH" keepActions data-testid="setup-hosts-empty"
            actions={<Button size="sm" variant="secondary" onClick={() => onOpenSettings("machines")}>Add…</Button>} />
        )}
      </Rows>
      {importOpen && (
        <Suspense fallback={null}>
          <BrowserImportDialog open={importOpen} onOpenChange={setImportOpen}
            onImported={(result) => setImported(`Imported the logins of ${result.domainsImported} ${result.domainsImported === 1 ? "site" : "sites"}`)} />
        </Suspense>
      )}
    </div>
  );
}
