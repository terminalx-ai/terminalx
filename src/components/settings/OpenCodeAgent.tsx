// PRO-157: Settings → Agents → OpenCode (screens 10.14–10.16). Its version
// with an update notice, the program it runs as, its config file, the model
// providers it can use and the models the composer offers from them.
//
// Keys go where `opencode auth login` puts them (OpenCode's auth.json) and
// the picker's models are OpenCode's own per-provider list in its config
// file, so the CLI on its own and every TerminalX tab agree.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { thisComputer, fileManager } from "@/lib/platform";
import { bindingText } from "@/lib/shortcuts";
import { invoke } from "@tauri-apps/api/core";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { BookOpen, Check, ChevronRight, CircleAlert, CircleCheck, Eye, EyeOff, FileText, FolderOpen, KeyRound, Plus, RefreshCw, Search, Settings2, Trash2, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentSetup } from "@/components/session/AgentSetup";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { compareAgentVersions } from "@/lib/agentVersion";
import type { AgentReadiness } from "@/lib/agentReadiness";
import {
  agentExecutables, errorMessage, opencode, openrouterUsage,
  type OpenCodeCatalogProvider, type OpenCodeConnected, type OpenCodeCustomSdk, type OpenCodeOverview, type OpenRouterUsageSnapshot,
} from "@/lib/api";
import { cn } from "@/lib/cn";
import { showError } from "@/lib/errorToasts";
import { refreshModels } from "@/lib/models";
import type { HarnessInfo } from "@/types/session";
import { AgentConfigFileRow, AgentExecutableRow, shortPath } from "./AgentExecutable";
import { RegisteredSetting } from "./settingsRegistry";

const DOCS = "https://opencode.ai/docs";
const CUSTOM_PROVIDER_ID = "__custom__";

function slugifyProviderId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 64);
}

/** "Add your first provider" (10.15), in the design's order. */
const POPULAR = ["anthropic", "openai", "openrouter", "ollama"] as const;
/** The short list under "Add a provider" before "View all providers" (10.14). */
const SHORTLIST = ["groq", "google", "mistral", "deepseek", "xai", "togetherai", "fireworks-ai", "ollama"] as const;

/** A provider's line, as the screens write them; others get the general one. */
const BLURBS: Record<string, string> = {
  anthropic: "Claude models, with your Anthropic API key",
  openai: "GPT models, with your OpenAI API key",
  openrouter: "One key for models from many labs, billed by OpenRouter.",
  ollama: `Models running on ${thisComputer} · no key needed`,
  groq: "Fast hosted open-weight models. Connect it, then add the models you want in the picker.",
};
const blurb = (provider: { id: string; name: string }) => BLURBS[provider.id] ?? `Models from ${provider.name}. Connect it, then add the models you want in the picker.`;

/** Where each well-known provider hands out API keys. */
const KEY_PAGES: Record<string, string> = {
  anthropic: "https://console.anthropic.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  openrouter: "https://openrouter.ai/settings/keys",
  groq: "https://console.groq.com/keys",
  google: "https://aistudio.google.com/app/apikey",
  mistral: "https://console.mistral.ai/api-keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  xai: "https://console.x.ai",
  togetherai: "https://api.together.ai/settings/api-keys",
  "fireworks-ai": "https://app.fireworks.ai/settings/users/api-keys",
};

const TONES = ["text-accent", "text-add", "text-merged", "text-destructive", "text-info", "text-warning", "text-foreground", "text-muted-foreground"];
function tone(id: string): string {
  let hash = 0;
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[hash % TONES.length];
}

function Mark({ provider }: { provider: { id: string; name: string } }) {
  return <span aria-hidden className={cn("grid size-6 shrink-0 place-items-center rounded-md border border-hairline bg-muted text-2xs font-semibold", tone(provider.id))}>
    {provider.name.slice(0, 1)}
  </span>;
}

function countLabel(provider: OpenCodeConnected): { text: string; warn: boolean } {
  if (provider.models.length) return { text: `${provider.models.length} ${provider.models.length === 1 ? "model" : "models"}`, warn: false };
  return { text: "No models yet", warn: true };
}

/** OpenCode's providers and models, read again after every change made here. */
function useOpenCode() {
  const [overview, setOverview] = useState<OpenCodeOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setOverview(await opencode.overview()); setError(null); } catch (e) { setError(errorMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  /** A change OpenCode tabs and the composer's picker must hear about. */
  const take = useCallback((next: OpenCodeOverview) => { setOverview(next); void refreshModels(); }, []);
  return { overview, error, load, take };
}

function useLatest(version: string | null): string | null {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    if (!version) return;
    let live = true;
    invoke<string | null>("agent_latest_version", { harness: "opencode" })
      .then((found) => live && setLatest(found ?? null)).catch(() => live && setLatest(null));
    return () => { live = false; };
  }, [version]);
  return latest;
}

/** The OpenCode tab of Settings → Agents. */
export function OpenCodeAgent({ harness, readiness, checking, recheck }: {
  harness: HarnessInfo;
  readiness: AgentReadiness | null;
  checking: boolean;
  recheck: () => void;
}) {
  const { overview, error, load, take } = useOpenCode();
  const [configure, setConfigure] = useState<{ provider: string | null } | null>(null);
  const [orUsage, setOrUsage] = useState<OpenRouterUsageSnapshot | null>(null);
  const openRouterConnected = overview?.connected.some((p) => p.id === "openrouter") ?? false;
  useEffect(() => {
    if (!openRouterConnected) {
      setOrUsage(null);
      return;
    }
    let live = true;
    openrouterUsage.fetch().then((snap) => live && setOrUsage(snap)).catch(() => {});
    return () => { live = false; };
  }, [openRouterConnected]);
  const version = readiness?.version ?? null;
  const latest = useLatest(version);
  const update = version && latest && (compareAgentVersions(latest, version) ?? 0) > 0 ? latest : null;
  const installed = readiness?.state !== "missing" && !!harness.path;

  return <div>
    <div className="mt-4 flex items-center gap-2 text-xs">
      {!installed && checking
        ? <ProcessingMark decorative className="-m-0.5 size-3" />
        : <span aria-hidden className={cn("size-2 shrink-0 rounded-full", installed ? "bg-add" : "bg-faint")} />}
      <span role="status" className="min-w-0">
        {checking && !readiness ? "Checking…" : installed ? <>Installed{version ? ` · ${version}` : ""}</> : "Not installed"}
      </span>
      {update && <span data-testid="opencode-update" className="inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded bg-info/12 px-1.5 text-2xs font-medium text-info">
        Update available · {update}
      </span>}
      <span className="ml-auto flex shrink-0 gap-1">
        {installed && <Button size="xs" variant="ghost" className="text-xs" onClick={() => void agentExecutables.reveal("opencode").catch((e: unknown) => showError(`Couldn’t show OpenCode in ${fileManager}`, e))}>
          <FolderOpen /> Open in {fileManager}
        </Button>}
        <Button size="xs" variant="ghost" className="text-xs" onClick={() => void opencode.openLogs().catch((e: unknown) => showError("Couldn’t open OpenCode’s logs", e))}>
          <FileText /> View logs
        </Button>
        <Button size="xs" variant="ghost" className="text-xs" onClick={() => void openExternalWebUrl(DOCS)}><BookOpen /> Docs</Button>
        <Button size="xs" variant="ghost" className="text-xs" disabled={checking} onClick={() => { recheck(); void load(); }}>
          {checking ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh
        </Button>
      </span>
    </div>
    {update && <p className="mt-1 text-xs text-faint">Run <span className="font-mono text-xs">opencode upgrade</span> in a terminal, then Refresh. Tabs already open keep the version they started with.</p>}
    <dl className="mt-2 rounded-lg border border-hairline">
      {([
        ["Executable", harness.path ? <span className="font-mono text-xs">{shortPath(harness.path)}</span> : null],
        ["Connection", "OpenCode ACP / Server · OpenRouter & 235+ providers"],
        ["OpenRouter", orUsage?.connected && !orUsage.error ? (
          <span className="font-mono text-xs">
            Used ${(orUsage.usageUsd ?? 0).toFixed(2)}
            {orUsage.limitRemainingUsd != null ? ` · Remaining $${orUsage.limitRemainingUsd.toFixed(2)}` : ""}
          </span>
        ) : null],
        ["Config", overview ? <span className="font-mono text-xs">{overview.configPath}</span> : null],
      ] as [string, ReactNode][]).filter(([, value]) => value).map(([label, value]) => <div key={label} className="grid h-8 grid-cols-[150px_1fr] items-center border-b border-hairline px-3 text-xs last:border-0">
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="truncate">{value}</dd>
      </div>)}
    </dl>
    {!installed && !checking && <div className="mt-3"><AgentSetup harness={harness} value={readiness} checking={checking} onRefresh={recheck} headless /></div>}
    <div className="mt-2">
      <RegisteredSetting setting="agents.executable" instance="opencode">
        <div><AgentExecutableRow harness="opencode" agentName="OpenCode" onChanged={recheck} /></div>
      </RegisteredSetting>
      <RegisteredSetting setting="agents.settingsFile" instance="opencode">
        <div><AgentConfigFileRow harness="opencode" title="OpenCode config" last /></div>
      </RegisteredSetting>
    </div>

    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    {overview?.configProblem && <p role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning">
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />{overview.configProblem}
    </p>}
    {overview?.authProblem && <p role="alert" data-testid="opencode-auth-problem" className="mt-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning">
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />{overview.authProblem}
    </p>}

    <RegisteredSetting setting="agents.opencodeProviders"><div>
    <SectionHead title="Providers" description="Where OpenCode gets its models. Keys are saved where opencode auth login saves them."
      action={<Button size="xs" variant="outline" className="text-xs" disabled={!overview} onClick={() => setConfigure({ provider: null })}><Settings2 /> Configure providers</Button>} />
    {overview && (overview.connected.length
      ? <div className="mt-2 rounded-lg border border-hairline" data-testid="opencode-providers">
        {overview.connected.map((provider) => {
          const count = countLabel(provider);
          return <button key={provider.id} type="button" onClick={() => setConfigure({ provider: provider.id })}
            className="flex h-11 w-full items-center gap-3 border-b border-hairline px-3.5 text-left text-xs outline-none last:border-0 hover:bg-veil-card focus-visible:bg-veil-card">
            <Mark provider={provider} />
            <span className="font-medium">{provider.name}</span>
            <CircleCheck aria-label="Connected" className="size-3.5 text-add" />
            <span className={cn("ml-auto text-xs", count.warn ? "text-warning" : "text-muted-foreground")}>{count.text}</span>
          </button>;
        })}
      </div>
      : <div className="mt-2 grid place-items-center rounded-lg border border-dashed border-hairline px-4 py-6 text-center" data-testid="opencode-no-providers">
        <div className="text-xs font-medium">No providers yet</div>
        <div className="mt-0.5 text-xs text-muted-foreground">OpenCode can’t start a chat until it has a model provider.</div>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => setConfigure({ provider: null })}><Plus /> Add provider</Button>
      </div>)}

    <SectionHead title="Models in the picker" description="Only models you add from a provider appear in the composer." />
    {overview && <PickerModels overview={overview} take={take} onAdd={() => setConfigure({ provider: overview.connected[0]?.id ?? null })} />}

    </div></RegisteredSetting>

    {configure && overview && <ConfigureProviders overview={overview} take={take} initial={configure.provider} onClose={() => setConfigure(null)} />}
  </div>;
}

function SectionHead({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="mb-1 mt-6 flex items-end gap-3">
    <div className="min-w-0 flex-1">
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
    </div>
    {action}
  </div>;
}

function FilterField({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return <div className="flex h-8 min-w-0 items-center gap-2 rounded-md border border-hairline bg-card px-2.5 text-xs focus-within:ring-2 focus-within:ring-ring/40">
    <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
    <input aria-label={label} placeholder={label} value={value} onChange={(event) => onChange(event.target.value)} spellCheck={false}
      className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
  </div>;
}

const matches = (filter: string, ...texts: string[]) => !filter.trim() || texts.some((text) => text.toLowerCase().includes(filter.trim().toLowerCase()));

/** "Models in the picker": every model added from every provider, with Remove. */
function PickerModels({ overview, take, onAdd }: { overview: OpenCodeOverview; take: (next: OpenCodeOverview) => void; onAdd: () => void }) {
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const shown = overview.models.filter((model) => matches(filter, model.name, model.id, model.providerName));
  const remove = async (provider: string, model: string, id: string) => {
    setBusy(id);
    try { take(await opencode.removeModel(provider, model)); } catch (e) { showError("Couldn’t take the model out of the picker", e); } finally { setBusy(null); }
  };
  return <div className="mt-2">
    <FilterField value={filter} onChange={setFilter} label="Filter models" />
    {overview.models.length === 0
      ? <p className="mt-2 text-xs text-muted-foreground" data-testid="opencode-no-models">
        No models yet. {overview.connected.length ? <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={onAdd}>Add one from a provider</button> : "Connect a provider, then add the models you want."} New OpenCode tabs let OpenCode choose until then.
      </p>
      : <ul aria-label="Models in the picker" className="mt-2 rounded-lg border border-hairline">
        {shown.map((model) => <li key={model.id} className="flex h-10 items-center gap-3 border-b border-hairline px-3.5 text-xs last:border-0">
          <Mark provider={{ id: model.provider, name: model.providerName }} />
          <span className="min-w-0 truncate font-medium">{model.name}</span>
          <span className="min-w-0 truncate font-mono text-xs text-faint">{model.id}</span>
          <Button size="xs" variant="ghost" aria-label={`Remove ${model.name}`} className="ml-auto shrink-0 text-muted-foreground" disabled={busy === model.id}
            onClick={() => void remove(model.provider, model.model, model.id)}>
            {busy === model.id ? <ProcessingMark size="icon" tone="current" decorative /> : <X />}
          </Button>
        </li>)}
        {shown.length === 0 && <li className="px-3.5 py-2.5 text-xs text-faint">No model matches “{filter}”.</li>}
      </ul>}
  </div>;
}

/** The Configure providers dialog (10.14–10.16). */
function ConfigureProviders({ overview, take, initial, onClose }: {
  overview: OpenCodeOverview;
  take: (next: OpenCodeOverview) => void;
  initial: string | null;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(initial);
  const [search, setSearch] = useState("");
  const [all, setAll] = useState(false);
  const connectedIds = new Set(overview.connected.map((provider) => provider.id));
  const byId = useMemo(() => new Map(overview.catalog.map((provider) => [provider.id, provider])), [overview.catalog]);
  const others = overview.catalog.filter((provider) => !connectedIds.has(provider.id));
  const shortlist = SHORTLIST.map((id) => byId.get(id)).filter((provider): provider is OpenCodeCatalogProvider => !!provider && !connectedIds.has(provider.id));
  const searching = !!search.trim();
  const addable = searching || all ? others.filter((provider) => matches(search, provider.name, provider.id)) : shortlist;
  const connected = overview.connected.filter((provider) => matches(search, provider.name, provider.id));
  const current = selected ? overview.connected.find((provider) => provider.id === selected) ?? null : null;
  const [note, setNote] = useState<{ provider: string; text: string } | null>(null);
  const catalogEntry = selected ? byId.get(selected) ?? null : null;

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent width="max-w-[800px]" className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0" showClose={false} data-testid="configure-providers">
      <div className="flex shrink-0 items-start gap-3 px-5 pb-3 pt-4">
        <div className="min-w-0 flex-1">
          <DialogTitle className="text-sm font-semibold">Configure providers</DialogTitle>
          <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
            Model providers for OpenCode on {thisComputer}. Keys are saved in OpenCode’s <span className="font-mono text-xs">{overview.authPath}</span>, as <span className="font-mono text-xs">opencode auth login</span> saves them.
          </DialogDescription>
        </div>
        <button type="button" aria-label="Close" onClick={onClose} className="ml-auto text-faint hover:text-foreground"><X className="size-4" /></button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col border-t border-hairline sm:h-[min(520px,calc(100dvh-11rem))] sm:flex-row">
        <div className="flex max-h-44 w-full shrink-0 flex-col border-b border-hairline sm:max-h-none sm:w-[262px] sm:border-r sm:border-b-0">
          <div className="p-2.5 pb-0"><FilterField value={search} onChange={setSearch} label="Search providers" /></div>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
            <ListHead>Connected{overview.connected.length ? ` · ${overview.connected.length}` : ""}</ListHead>
            {connected.length
              ? connected.map((provider) => {
                const count = countLabel(provider);
                return <ProviderItem key={provider.id} provider={provider} selected={selected === provider.id} onSelect={() => setSelected(provider.id)}
                  trailing={<><CircleCheck aria-label="Connected" className="size-3.5 text-add" /><span className={cn("whitespace-nowrap text-2xs", count.warn ? "text-warning" : "text-faint")}>{count.text}</span></>} />;
              })
              : <div className="px-2.5 py-1 text-xs text-faint">None yet</div>}
            <ListHead>{searching ? "Matching providers" : all ? `All providers · ${others.length}` : "Add a provider"}</ListHead>
            {addable.map((provider) => <ProviderItem key={provider.id} provider={provider} selected={selected === provider.id} onSelect={() => setSelected(provider.id)}
              trailing={provider.local ? <span className="text-2xs text-faint">local</span> : null} />)}
            {searching && addable.length === 0 && <div className="px-2.5 py-1 text-xs text-faint">No provider matches “{search}”.</div>}
            {!searching && !all && <button type="button" onClick={() => setAll(true)} className="flex h-9 items-center gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground">
              View all providers ({overview.catalog.length})<ChevronRight aria-hidden className="size-3.5" />
            </button>}
            <button type="button" aria-pressed={selected === CUSTOM_PROVIDER_ID} onClick={() => setSelected(CUSTOM_PROVIDER_ID)}
              className={cn("mt-1 flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left text-xs text-muted-foreground outline-none hover:bg-veil-card hover:text-foreground focus-visible:bg-veil-card", selected === CUSTOM_PROVIDER_ID && "bg-selected text-foreground")}>
              <Plus aria-hidden className="size-3.5 shrink-0" />
              <span>Add custom provider</span>
            </button>
            {overview.catalogProblem && <p className="px-2.5 py-1 text-xs text-warning">{overview.catalogProblem}</p>}
          </div>
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto p-5">
          {selected === CUSTOM_PROVIDER_ID
            ? <CustomProviderForm take={take} onCancel={() => setSelected(null)}
              onConnected={(id, text) => { setNote(text ? { provider: id, text } : null); setSelected(id); }} />
            : current
              ? <ConnectedDetail key={current.id} provider={current} entry={catalogEntry} authPath={overview.authPath} take={take} onGone={() => { setNote(null); setSelected(null); }}
                note={note?.provider === current.id ? note.text : null} onNote={(text) => setNote(text ? { provider: current.id, text } : null)} />
              : catalogEntry
                ? <ConnectForm key={catalogEntry.id} provider={catalogEntry} take={take} onCancel={() => setSelected(null)}
                  onConnected={(id, text) => { setNote(text ? { provider: id, text } : null); setSelected(id); }} />
                : <FirstProvider catalog={byId} total={overview.catalog.length} onPick={setSelected} />}
        </div>
      </div>
      <div className="flex items-center gap-3 border-t border-hairline px-5 py-3">
        <span className="text-xs text-faint">OpenCode picks up provider changes in new tabs.</span>
        <Button size="sm" className="ml-auto" onClick={onClose}>Done</Button>
      </div>
    </DialogContent>
  </Dialog>;
}

function ListHead({ children }: { children: ReactNode }) {
  return <div className="px-2.5 pb-1 pt-3 text-2xs font-medium uppercase tracking-[.08em] text-faint">{children}</div>;
}

function ProviderItem({ provider, selected, onSelect, trailing }: { provider: { id: string; name: string }; selected: boolean; onSelect: () => void; trailing?: ReactNode }) {
  return <button type="button" aria-pressed={selected} onClick={onSelect}
    className={cn("flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left outline-none hover:bg-veil-card focus-visible:bg-veil-card", selected && "bg-selected")}>
    <Mark provider={provider} />
    <span className="flex-1 truncate text-xs">{provider.name}</span>
    {trailing}
  </button>;
}

/** "Add your first provider" (10.15). */
function FirstProvider({ catalog, total, onPick }: { catalog: Map<string, OpenCodeCatalogProvider>; total: number; onPick: (id: string) => void }) {
  return <div>
    <div className="text-sm font-semibold">Add your first provider</div>
    <p className="mt-1 text-xs text-muted-foreground">OpenCode needs a model provider before it can run. Paste an API key, or point it at a server on {thisComputer} such as Ollama.</p>
    <ListHead>Popular</ListHead>
    <div className="rounded-lg border border-hairline">
      {POPULAR.map((id) => catalog.get(id)).filter((provider): provider is OpenCodeCatalogProvider => !!provider).map((provider) =>
        <div key={provider.id} className="flex items-center gap-3 border-b border-hairline px-3.5 py-2.5 last:border-0">
          <Mark provider={provider} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">{provider.name}</div>
            <div className="truncate text-xs text-muted-foreground">{blurb(provider)}</div>
          </div>
          <Button size="xs" variant="outline" className="shrink-0" aria-label={`Add ${provider.name}`} onClick={() => onPick(provider.id)}>Add</Button>
        </div>)}
    </div>
    <div className="mt-3 flex items-center gap-3 rounded-lg border border-dashed border-hairline px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium">Custom provider</div>
        <div className="truncate text-xs text-muted-foreground">Any OpenAI-compatible or Anthropic endpoint (vLLM, LM Studio, LiteLLM, etc.)</div>
      </div>
      <Button size="xs" variant="outline" className="shrink-0" onClick={() => onPick(CUSTOM_PROVIDER_ID)}>Add custom</Button>
    </div>
    <p className="mt-2 text-xs text-faint">Or search all {total} providers on the left.</p>
  </div>;
}

/** Add any custom OpenAI-compatible or Anthropic provider natively to OpenCode's config. */
function CustomProviderForm({ take, onCancel, onConnected }: {
  take: (next: OpenCodeOverview) => void;
  onCancel: () => void;
  onConnected: (id: string, note: string | null) => void;
}) {
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idEdited, setIdEdited] = useState(false);
  const [sdk, setSdk] = useState<OpenCodeCustomSdk>("@ai-sdk/openai-compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedId = id.trim().toLowerCase();
  const ready = Boolean(normalizedId && baseUrl.trim());

  const handleNameChange = (value: string) => {
    setName(value);
    if (!idEdited) {
      setId(slugifyProviderId(value));
    }
  };

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    const models = modelsText
      .split(/[\n,]+/)
      .map((model) => model.trim())
      .filter(Boolean);
    try {
      const result = await opencode.connectCustom({
        id: normalizedId,
        name: name.trim() || normalizedId,
        sdk,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || null,
        models,
      });
      take(result.overview);
      onConnected(normalizedId, result.check.result === "notChecked" ? result.check.reason : null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return <div data-testid="custom-provider-form">
    <div className="text-sm font-semibold">Add custom provider</div>
    <p className="mt-1 text-xs text-muted-foreground">
      Configure any OpenAI-compatible or Anthropic endpoint (such as vLLM, LM Studio, LiteLLM, or a private gateway) directly in OpenCode’s config file.
    </p>
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1.5">
        <label className="text-xs font-medium" htmlFor="custom-provider-name">Display name</label>
        <input id="custom-provider-name" value={name} onChange={(event) => handleNameChange(event.target.value)} spellCheck={false} autoFocus
          placeholder="Local vLLM"
          className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      </div>
      <div className="grid gap-1.5">
        <label className="text-xs font-medium" htmlFor="custom-provider-id">Provider ID</label>
        <input id="custom-provider-id" value={id} onChange={(event) => { setId(event.target.value); setIdEdited(true); }} spellCheck={false}
          placeholder="local-vllm"
          className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      </div>
    </div>
    <div className="mt-3 grid gap-1.5">
      <label className="text-xs font-medium" htmlFor="custom-provider-sdk">SDK</label>
      <select id="custom-provider-sdk" value={sdk} onChange={(event) => setSdk(event.target.value as OpenCodeCustomSdk)}
        className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
        <option value="@ai-sdk/openai-compatible">@ai-sdk/openai-compatible (OpenAI-compatible)</option>
        <option value="@ai-sdk/anthropic">@ai-sdk/anthropic (Anthropic)</option>
      </select>
    </div>
    <div className="mt-3 grid gap-1.5">
      <label className="text-xs font-medium" htmlFor="custom-provider-base-url">Base URL</label>
      <input id="custom-provider-base-url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} spellCheck={false}
        placeholder="http://localhost:8000/v1"
        className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      <p className="text-xs text-faint">Use https:// for remote endpoints; plain http:// is allowed for localhost.</p>
    </div>
    <div className="mt-3 grid gap-1.5">
      <label className="text-xs font-medium">API key (optional)</label>
      <SecretField label="Custom provider API key" value={apiKey} onChange={setApiKey}
        placeholder="Optional — leave blank for keyless local servers" onSubmit={() => void submit()} />
    </div>
    <div className="mt-3 grid gap-1.5">
      <label className="text-xs font-medium" htmlFor="custom-provider-models">Initial model IDs (optional)</label>
      <input id="custom-provider-models" value={modelsText} onChange={(event) => setModelsText(event.target.value)} spellCheck={false}
        placeholder="qwen2.5-coder-32b, llama-3.3-70b"
        onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey || !event.shiftKey)) { event.preventDefault(); void submit(); } }}
        className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      <p className="text-xs text-faint">Comma-separated model IDs to add to the picker immediately. You can add more later.</p>
    </div>
    {error && <p role="alert" className="mt-3 text-xs text-destructive">{error}</p>}
    <div className="mt-4 flex justify-end gap-2">
      <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
      <Button size="sm" disabled={!ready || busy} onClick={() => void submit()}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Save custom provider
        <kbd aria-hidden className="ml-1 text-2xs opacity-70">{bindingText("mod+enter")}</kbd>
      </Button>
    </div>
  </div>;
}

function SecretField({ label, value, onChange, placeholder, onSubmit, autoFocus }: { label: string; value: string; onChange: (value: string) => void; placeholder: string; onSubmit: () => void; autoFocus?: boolean }) {
  const [shown, setShown] = useState(false);
  return <div className="flex h-8 min-w-0 items-center gap-2 rounded-md border border-hairline bg-card px-2.5 focus-within:ring-2 focus-within:ring-ring/40">
    <input aria-label={label} type={shown ? "text" : "password"} value={value} placeholder={placeholder} autoComplete="off" spellCheck={false} autoFocus={autoFocus}
      onChange={(event) => onChange(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey || !event.shiftKey)) { event.preventDefault(); onSubmit(); } }}
      className="min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-faint" />
    <button type="button" aria-label={shown ? "Hide the key" : "Show the key"} onClick={() => setShown(!shown)} className="text-faint hover:text-foreground">
      {shown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
    </button>
  </div>;
}

/** A provider not connected yet: its key and base URL (10.14), or Ollama's server. */
function ConnectForm({ provider, take, onCancel, onConnected, replacing }: {
  provider: OpenCodeCatalogProvider;
  take: (next: OpenCodeOverview) => void;
  onCancel: () => void;
  /** `note`: why the key could not be checked, when it could not. */
  onConnected: (id: string, note: string | null) => void;
  replacing?: OpenCodeConnected;
}) {
  const [key, setKey] = useState("");
  // The address in OpenCode's config, kept while disconnected: a reconnect starts from it.
  const saved = replacing?.baseUrl ?? provider.baseUrl ?? null;
  const [baseUrl, setBaseUrl] = useState(saved ?? (provider.local ? provider.api ?? "" : ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyPage = KEY_PAGES[provider.id];
  const ready = provider.local ? !!baseUrl.trim() : !!key.trim();
  // Emptying a saved address drops it from the config, so it is said out loud, with a way back.
  const clearing = !provider.local && !!saved && !baseUrl.trim();
  const connect = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Unchanged means "leave it": the key is checked at, and kept on, the saved address. "" clears it.
      const result = await opencode.connect(provider.id, key, baseUrl.trim() === (saved ?? "") ? undefined : baseUrl.trim());
      take(result.overview);
      onConnected(provider.id, result.check.result === "notChecked" ? result.check.reason : null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return <div data-testid="connect-provider">
    {!replacing && <div className="flex items-center gap-2.5">
      <Mark provider={provider} />
      <div className="text-sm font-semibold">{provider.name}</div>
      <span className="inline-flex h-[18px] items-center rounded bg-veil-strong px-1.5 text-2xs font-medium text-muted-foreground">Not connected</span>
      {keyPage && <button type="button" onClick={() => void openExternalWebUrl(keyPage)} className="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">Get a key</button>}
    </div>}
    {!replacing && <p className="mt-1 text-xs text-muted-foreground">{blurb(provider)}</p>}
    {!provider.local && <div className="mt-4 grid gap-1.5">
      <label className="text-xs font-medium">{replacing ? "New API key" : "API key"}</label>
      <SecretField label={`${provider.name} API key`} value={key} onChange={setKey} placeholder={provider.env[0] ?? "API key"} onSubmit={() => void connect()} autoFocus />
      <p className="text-xs text-faint">Paste it here; it’s checked with {provider.name} before saving.</p>
    </div>}
    <div className="mt-4 grid gap-1.5">
      <label className="text-xs font-medium" htmlFor={`base-url-${provider.id}`}>Base URL</label>
      <input id={`base-url-${provider.id}`} value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} spellCheck={false} placeholder={provider.api ?? "https://…"}
        className="h-8 min-w-0 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      {clearing
        ? <div role="status" data-testid="base-url-clearing" className="flex items-start gap-2 text-xs text-destructive">
          <span className="min-w-0">{replacing ? "Saving" : "Connecting"} removes the saved address <span className="break-all font-mono">{saved}</span>; the key then goes to {provider.name} directly.</span>
          <button type="button" onClick={() => setBaseUrl(saved ?? "")} className="shrink-0 underline underline-offset-2 hover:text-foreground">Keep it</button>
        </div>
        : <p className="text-xs text-faint">{provider.local ? `Where Ollama answers on ${thisComputer}. TerminalX checks that it does before saving.`
          : saved ? "Saved in OpenCode’s config, and kept. Empty it to send the key to the provider directly."
          : "Leave empty unless you go through a proxy or your own gateway."}</p>}
    </div>
    {error && <p role="alert" className="mt-3 text-xs text-destructive">{error}</p>}
    <div className="mt-4 flex justify-end gap-2">
      <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
      <Button size="sm" disabled={!ready || busy} onClick={() => void connect()}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} {replacing ? "Save key" : `Connect ${provider.name}`}
        <kbd aria-hidden className="ml-1 text-2xs opacity-70">{bindingText("mod+enter")}</kbd>
      </Button>
    </div>
  </div>;
}

/** A connected provider: its key with Replace and Disconnect, and its models (10.16). */
function ConnectedDetail({ provider, entry, authPath, take, onGone, note, onNote }: {
  provider: OpenCodeConnected;
  entry: OpenCodeCatalogProvider | null;
  authPath: string;
  take: (next: OpenCodeOverview) => void;
  onGone: () => void;
  /** Why its key was saved without being checked. */
  note: string | null;
  onNote: (note: string | null) => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disconnect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { take(await opencode.disconnect(provider.id)); onGone(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  const describe = provider.auth === "oauth" || provider.auth === "wellknown" ? "Signed in through OpenCode"
    : provider.auth === "config" ? (provider.maskedKey ? "In OpenCode’s config file" : provider.baseUrl ? `Server at ${provider.baseUrl}` : "In OpenCode’s config file")
      : `In ${authPath}`;
  return <div data-testid="connected-provider">
    <div className="flex items-center gap-2.5">
      <Mark provider={provider} />
      <div className="text-sm font-semibold">{provider.name}</div>
      <span className="inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded bg-add/12 px-1.5 text-2xs font-medium text-add"><Check className="size-3" />Connected</span>
    </div>
    <p className="mt-1 text-xs text-muted-foreground">{blurb(provider)}</p>
    <div className="mt-4 flex items-center gap-3 rounded-lg border border-hairline px-3.5 py-2.5 text-xs">
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-md bg-muted"><KeyRound className="size-4 text-muted-foreground" /></span>
      <div className="min-w-0 flex-1">
        <div>{provider.maskedKey ? <>API key <span className="font-mono text-xs">{provider.maskedKey}</span></> : provider.auth === "config" && provider.baseUrl ? "No key needed" : "Sign-in"}</div>
        <div className="text-xs text-faint">{describe}</div>
      </div>
      {entry && !entry.local && <Button size="xs" variant="outline" disabled={busy} onClick={() => setReplacing(!replacing)}>Replace</Button>}
      <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => void disconnect()}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Trash2 />} Disconnect
      </Button>
    </div>
    {replacing && entry && <div className="mt-2 rounded-lg border border-hairline px-3.5 pb-3 pt-1">
      <ConnectForm provider={entry} take={take} replacing={provider} onCancel={() => setReplacing(false)} onConnected={(_, text) => { onNote(text); setReplacing(false); }} />
    </div>}
    {note && <p role="note" className="mt-2 text-xs text-warning">Saved without a check: {note}</p>}
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    <ProviderModels provider={provider} entry={entry} take={take} />
  </div>;
}

/** A provider's models in the picker: add by ID, or pick from the catalogue. */
function ProviderModels({ provider, entry, take }: { provider: OpenCodeConnected; entry: OpenCodeCatalogProvider | null; take: (next: OpenCodeOverview) => void }) {
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [catalogue, setCatalogue] = useState<{ id: string; name: string }[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!browsing || catalogue) return;
    opencode.catalogModels(provider.id).then(setCatalogue).catch((e) => { setError(errorMessage(e)); setCatalogue([]); });
  }, [browsing, catalogue, provider.id]);
  const change = async (model: string, add: boolean) => {
    if (busy) return;
    setBusy(model);
    setError(null);
    try {
      take(await (add ? opencode.addModel(provider.id, model) : opencode.removeModel(provider.id, model)));
      if (add && model === draft.trim()) setDraft("");
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  };
  const names = new Map((catalogue ?? []).map((model) => [model.id, model.name]));
  const shown = provider.models.filter((model) => matches(filter, model, names.get(model) ?? ""));
  const size = entry?.modelCount ?? provider.catalogModels;
  return <div className="mt-5">
    <div className="flex items-center gap-3">
      <div className="text-xs font-medium">Models</div>
      <span className="text-xs text-faint">{provider.models.length} in the picker</span>
      <div className="ml-auto w-[200px]"><FilterField value={filter} onChange={setFilter} label="Filter models" /></div>
    </div>
    {provider.models.length === 0
      ? <div className="mt-3 rounded-lg border border-dashed border-hairline px-4 py-4">
        <div className="text-xs font-medium">Add your first {provider.name} model</div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {size > 0 ? `${provider.name} serves ${size > 20 ? `more than ${Math.floor(size / 10) * 10}` : size} models. ` : ""}OpenCode lists only the ones you add here, so the picker stays short.
        </p>
      </div>
      : <ul aria-label={`${provider.name} models in the picker`} className="mt-3 rounded-lg border border-hairline">
        {shown.map((model) => <li key={model} className="flex h-9 items-center gap-3 border-b border-hairline px-3 text-xs last:border-0">
          <span className="min-w-0 truncate font-mono text-xs">{model}</span>
          {names.get(model) && <span className="min-w-0 truncate text-faint">{names.get(model)}</span>}
          <Button size="xs" variant="ghost" aria-label={`Remove ${model}`} className="ml-auto shrink-0 text-muted-foreground" disabled={Boolean(busy)} onClick={() => void change(model, false)}>
            {busy === model ? <ProcessingMark size="icon" tone="current" decorative /> : <X />}
          </Button>
        </li>)}
      </ul>}
    <div className="mt-3 flex gap-2">
      <input ref={input} aria-label="Model ID" value={draft} onChange={(event) => setDraft(event.target.value)} spellCheck={false}
        placeholder={provider.id === "openrouter" ? "Model ID, such as deepseek/deepseek-v4" : "Model ID"}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); if (draft.trim()) void change(draft.trim(), true); } }}
        className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-card px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40" />
      <Button size="sm" variant="outline" className="shrink-0" disabled={!draft.trim() || !!busy} onClick={() => void change(draft.trim(), true)}>
        {busy && busy === draft.trim() ? <ProcessingMark size="icon" tone="current" decorative /> : <Plus />} Add model
      </Button>
    </div>
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    {size > 0 && <button type="button" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)} className="mt-2 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
      Or browse the catalogue and pick several at once.
    </button>}
    {browsing && <div className="mt-2 max-h-[220px] overflow-y-auto rounded-lg border border-hairline" data-testid="model-catalogue">
      {catalogue === null
        ? <div className="flex items-center gap-2 px-3 py-2 text-xs text-faint"><ProcessingMark tone="current" decorative className="size-3.5" />Reading the catalogue…</div>
        : catalogue.filter((model) => matches(filter, model.id, model.name)).map((model) => {
          const on = provider.models.includes(model.id);
          return <div key={model.id} className="flex h-9 items-center gap-3 border-b border-hairline px-3 text-xs last:border-0">
            <Checkbox checked={on} disabled={busy === model.id} onChange={(next) => void change(model.id, next)} label={`${model.name} (${model.id})`} className="min-w-0 flex-1 text-xs text-foreground">
              <span className="truncate">{model.name}</span><span className="ml-auto truncate font-mono text-xs text-faint">{model.id}</span>
            </Checkbox>
          </div>;
        })}
    </div>}
  </div>;
}
