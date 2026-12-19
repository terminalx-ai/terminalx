import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import {
  agentSettings,
  DEFAULT_AGENT_FAILOVER,
  errorMessage,
  FAILOVER_MAX_HOPS_OPTIONS,
  type AgentFailoverLogEntry,
  type AgentFailoverSettings as FailoverConfig,
  type AgentFailoverTarget,
} from "@/lib/api";
import { EFFORT_LABEL, prettyModelId, refreshModels, useModels } from "@/lib/models";
import { thisComputer } from "@/lib/platform";
import { useSessionStore } from "@/lib/sessions";
import { useSettingsFile } from "@/lib/settingsFile";
import type { HarnessInfo } from "@/types/session";
import { RegisteredSetting } from "./settingsRegistry";

const CONTEXT_MODES: { value: "full" | "focused"; label: string }[] = [
  { value: "full", label: "Full transcript" },
  { value: "focused", label: "Recent context" },
];

const OUTCOMES: Record<AgentFailoverLogEntry["outcome"], string> = {
  switched: "Switched",
  noneAvailable: "No fallback available",
  failed: "Failover failed",
};

/** Move item at `index` by `by` slots without mutating the source array. */
export function moveTarget<T>(items: readonly T[], index: number, by: -1 | 1): T[] {
  const nextIndex = index + by;
  if (nextIndex < 0 || nextIndex >= items.length) return [...items];
  const next = [...items];
  [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
  return next;
}

/** Seed a sensible default fallback order from installed/available harnesses. */
export function seedChainFromHarnesses(harnesses: readonly Pick<HarnessInfo, "id" | "name" | "available">[]): AgentFailoverTarget[] {
  const preferredOrder = ["claude", "codex", "antigravity", "opencode", "gemini", "cursor", "copilot"];
  const available = harnesses.filter((h) => h.available);
  const sorted = [...available].sort((a, b) => {
    const ai = preferredOrder.indexOf(a.id);
    const bi = preferredOrder.indexOf(b.id);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.name.localeCompare(b.name);
  });
  return sorted.map((h) => ({ harness: h.id, model: "" }));
}

export function failoverLogLine(entry: AgentFailoverLogEntry): string {
  const to = entry.toLabel ? ` → ${entry.toLabel}` : "";
  return `${OUTCOMES[entry.outcome]} · ${entry.fromLabel}${to}`;
}

function normalizeConfig(raw?: FailoverConfig | null): FailoverConfig {
  if (!raw) return DEFAULT_AGENT_FAILOVER;
  return {
    enabled: Boolean(raw.enabled),
    chain: Array.isArray(raw.chain)
      ? raw.chain.map((t) => ({ harness: t.harness, model: t.model ?? "", effort: t.effort ?? null }))
      : [],
    contextMode: raw.contextMode === "focused" ? "focused" : "full",
    notify: raw.notify ?? true,
    maxHops: typeof raw.maxHops === "number" && raw.maxHops >= 1 && raw.maxHops <= 10 ? raw.maxHops : 4,
  };
}

/**
 * Settings → Agents: automatic cross-agent failover when quota is exhausted
 * within the same session. Hands off conversation context to the next available
 * agent in the priority chain and resumes from the last checkpoint.
 */
export function AgentFailoverSettings() {
  const { revision } = useSettingsFile();
  const harnesses = useSessionStore().harnesses;
  const allModels = useModels();
  const [config, setConfig] = useState<FailoverConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addHarnessId, setAddHarnessId] = useState("");
  const [modelDrafts, setModelDrafts] = useState<Record<number, string>>({});

  useEffect(() => {
    if (config?.enabled) void refreshModels();
  }, [config?.enabled]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => agentSettings.get())
      .then((settings) => {
        if (!live) return;
        const normalized = normalizeConfig(settings.failover);
        setConfig(normalized);
        setModelDrafts({});
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [revision]);

  const harnessById = useMemo(
    () => new Map(harnesses.map((h) => [h.id, h] as const)),
    [harnesses],
  );

  const addableHarnesses = useMemo(() => {
    const available = harnesses.filter((h) => h.available);
    const list = available.length > 0 ? available : harnesses;
    return list;
  }, [harnesses]);

  useEffect(() => {
    if (!addableHarnesses.length) return;
    const existingIds = new Set((config?.chain ?? []).map((t) => t.harness));
    const currentAlreadyAdded = addHarnessId !== "" && existingIds.has(addHarnessId);
    const firstNew = addableHarnesses.find((h) => !existingIds.has(h.id));
    if (!addHarnessId || !addableHarnesses.some((h) => h.id === addHarnessId) || (currentAlreadyAdded && firstNew)) {
      setAddHarnessId((firstNew ?? addableHarnesses[0]).id);
    }
  }, [addableHarnesses, addHarnessId, config?.chain]);

  const save = async (next: FailoverConfig) => {
    const previous = config;
    setConfig(next);
    setBusy(true);
    setError(null);
    try {
      const saved = await agentSettings.setFailover(next);
      setConfig(normalizeConfig(saved.failover));
      setModelDrafts({});
    } catch (e) {
      setConfig(previous);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = (enabled: boolean) => {
    if (!config) return;
    const chain = enabled && config.chain.length === 0 ? seedChainFromHarnesses(harnesses) : config.chain;
    void save({ ...config, enabled, chain });
  };

  const addTarget = () => {
    if (!config || !addHarnessId) return;
    const alreadyDefault = config.chain.some((t) => t.harness === addHarnessId && !(t.model?.trim()));
    if (alreadyDefault) return;
    void save({ ...config, chain: [...config.chain, { harness: addHarnessId, model: "" }] });
  };

  const commitModel = (index: number) => {
    if (!config) return;
    const draft = modelDrafts[index];
    if (draft === undefined) return;
    const trimmed = draft.trim();
    if (trimmed === (config.chain[index]?.model ?? "")) {
      setModelDrafts((prev) => {
        const next = { ...prev };
        delete next[index];
        return next;
      });
      return;
    }
    const nextChain = config.chain.map((item, i) => (i === index ? { ...item, model: trimmed } : item));
    void save({ ...config, chain: nextChain });
  };

  return (
    <div
      className="overflow-hidden rounded-xl border border-hairline bg-veil-card/40 px-4 [&_[data-setting-id]>div]:border-b-0 [&_[data-setting-id]>div]:py-3.5"
      data-testid="agent-failover-settings"
    >
      <RegisteredSetting
        setting="agents.failover"
        control={
          <Switch
            aria-label="Automatic agent failover on quota limit"
            checked={config?.enabled ?? false}
            disabled={config === null || busy}
            onCheckedChange={toggleEnabled}
          />
        }
      />

      {config?.enabled && (
        <div className="flex flex-col gap-3 border-t border-hairline py-3.5">
          <div>
            <div className="text-xs font-medium text-foreground" id="agent-failover-chain-heading">
              Fallback order
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              When the current agent hits its quota limit (and no other account for that agent has room), TerminalX opens the first available agent below in the same session, hands off the conversation context, and resumes automatically.
            </p>

            {config.chain.length === 0 ? (
              <p className="mt-2 rounded-md border border-dashed border-hairline px-3 py-2 text-xs text-muted-foreground">
                Add at least two agents below (for example Claude Code, Codex, or OpenCode with a local model) to enable automatic failover.
              </p>
            ) : (
              <ul
                aria-labelledby="agent-failover-chain-heading"
                className="mt-2 rounded-md border border-hairline bg-background/40"
              >
                {config.chain.map((target, index) => {
                  const info = harnessById.get(target.harness);
                  const label = info?.name ?? agentName(target.harness);
                  const unavailable = info ? !info.available : false;
                  const harnessModels = allModels.filter(
                    (m) => m.harness.toLowerCase() === target.harness.toLowerCase(),
                  );
                  const currentModel = target.model ?? "";
                  const selectedModelInfo = harnessModels.find((m) => m.id === currentModel);
                  const defaultModelInfo = harnessModels.find((m) => m.isDefault) ?? harnessModels[0];
                  const efforts = selectedModelInfo
                    ? selectedModelInfo.efforts
                    : defaultModelInfo?.efforts ?? [];
                  const modelValue = modelDrafts[index] ?? currentModel;
                  const hasCustomSaved =
                    Boolean(currentModel) && !harnessModels.some((m) => m.id === currentModel);
                  return (
                    <li
                      key={`${target.harness}:${index}`}
                      className="flex flex-wrap items-center gap-2 border-b border-hairline px-2.5 py-2 text-xs last:border-b-0"
                    >
                      <span className="w-4 shrink-0 text-right tabular-nums text-faint">{index + 1}.</span>
                      <AgentMark id={target.harness} className="size-3.5 shrink-0" decorative brand />
                      <span className="min-w-[6.5rem] font-medium text-foreground">{label}</span>
                      {unavailable && (
                        <span className="rounded bg-veil-raised px-1.5 py-0.5 text-2xs text-faint">
                          Not installed
                        </span>
                      )}
                      {harnessModels.length > 0 ? (
                        <select
                          aria-label={`Model for ${label}`}
                          value={currentModel}
                          disabled={busy}
                          onChange={(e) => {
                            const nextModel = e.target.value;
                            const nextInfo = harnessModels.find((m) => m.id === nextModel) ?? defaultModelInfo;
                            const nextEffort =
                              nextInfo && target.effort && nextInfo.efforts.includes(target.effort)
                                ? target.effort
                                : null;
                            const nextChain = config.chain.map((item, i) =>
                              i === index ? { ...item, model: nextModel, effort: nextEffort } : item,
                            );
                            void save({ ...config, chain: nextChain });
                          }}
                          className="min-w-[9rem] flex-1 rounded-md border border-hairline bg-background/70 px-2 py-1 text-xs text-foreground focus:border-accent focus:outline-none"
                        >
                          <option value="">Default model</option>
                          {hasCustomSaved && (
                            <option value={currentModel}>{prettyModelId(currentModel)}</option>
                          )}
                          {harnessModels.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.label || prettyModelId(model.id)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          aria-label={`Model override for ${label}`}
                          placeholder="Default model"
                          value={modelValue}
                          disabled={busy}
                          onChange={(e) => setModelDrafts((prev) => ({ ...prev, [index]: e.target.value }))}
                          onBlur={() => commitModel(index)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.currentTarget.blur();
                            }
                          }}
                          className="min-w-[8rem] flex-1 rounded-md border border-hairline bg-background/70 px-2 py-1 text-xs text-foreground placeholder:text-faint focus:border-accent focus:outline-none"
                        />
                      )}
                      {efforts.length > 0 && (
                        <select
                          aria-label={`Effort for ${label}`}
                          value={target.effort ?? ""}
                          disabled={busy}
                          onChange={(e) => {
                            const nextEffort = e.target.value || null;
                            const nextChain = config.chain.map((item, i) =>
                              i === index ? { ...item, effort: nextEffort } : item,
                            );
                            void save({ ...config, chain: nextChain });
                          }}
                          className="rounded-md border border-hairline bg-background/70 px-2 py-1 text-xs text-foreground focus:border-accent focus:outline-none"
                        >
                          <option value="">Default effort</option>
                          {efforts.map((effort) => (
                            <option key={effort} value={effort}>
                              {EFFORT_LABEL[effort] ?? effort}
                            </option>
                          ))}
                        </select>
                      )}
                      <div className="flex items-center gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Move ${label} up`}
                          disabled={busy || index === 0}
                          onClick={() => void save({ ...config, chain: moveTarget(config.chain, index, -1) })}
                        >
                          <ChevronUp />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Move ${label} down`}
                          disabled={busy || index === config.chain.length - 1}
                          onClick={() => void save({ ...config, chain: moveTarget(config.chain, index, 1) })}
                        >
                          <ChevronDown />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Remove ${label}`}
                          disabled={busy}
                          onClick={() =>
                            void save({
                              ...config,
                              chain: config.chain.filter((_, i) => i !== index),
                            })
                          }
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {addableHarnesses.length > 0 && (
              <div className="mt-2 flex items-center gap-2">
                <select
                  aria-label="Fallback agent to add"
                  value={addHarnessId}
                  disabled={busy}
                  onChange={(e) => setAddHarnessId(e.target.value)}
                  className="rounded-md border border-hairline bg-background/70 px-2.5 py-1 text-xs text-foreground focus:border-accent focus:outline-none"
                >
                  {addableHarnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}{h.available ? "" : " (not installed)"}
                    </option>
                  ))}
                </select>
                <Button size="xs" variant="outline" disabled={busy || !addHarnessId} onClick={addTarget}>
                  <Plus /> Add agent
                </Button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
            <div>
              <div className="text-xs font-medium text-foreground">Context to carry over</div>
              <p className="text-xs text-muted-foreground">
                Full transcript carries every message inline plus saved transcript paths; recent context carries the latest 40k characters plus paths.
              </p>
            </div>
            <Segmented
              aria-label="Context to carry over"
              value={config.contextMode}
              options={CONTEXT_MODES}
              disabled={busy}
              onChange={(contextMode) => void save({ ...config, contextMode })}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
            <div>
              <div className="text-xs font-medium text-foreground">Max automatic switches per session</div>
              <p className="text-xs text-muted-foreground">
                Stops automatic failover after this many switches within 30 minutes to prevent quota loops.
              </p>
            </div>
            <Segmented
              aria-label="Max automatic switches per session"
              value={String(config.maxHops)}
              options={FAILOVER_MAX_HOPS_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))}
              disabled={busy}
              onChange={(value) => void save({ ...config, maxHops: Number(value) })}
            />
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-hairline pt-3">
            <div>
              <div className="text-xs font-medium text-foreground">Notify on automatic agent switch</div>
              <p className="text-xs text-muted-foreground">
                Show a notification when a session out of view switches agents or runs out of fallback agents.
              </p>
            </div>
            <Switch
              aria-label="Notify on automatic agent switch"
              checked={config.notify}
              disabled={busy}
              onCheckedChange={(notify) => void save({ ...config, notify })}
            />
          </div>

          <FailoverSwitchLog />
        </div>
      )}

      {error && (
        <p role="alert" className="pb-3 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

const LOG_SHOWN = 5;

function FailoverSwitchLog() {
  const [entries, setEntries] = useState<AgentFailoverLogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => agentSettings.failoverLog())
      .then(
        (log) => {
          if (live) setEntries(log);
        },
        (e) => {
          if (live) setError(errorMessage(e));
        },
      );
    return () => {
      live = false;
    };
  }, []);

  const shown = entries ? (showAll ? entries : entries.slice(0, LOG_SHOWN)) : [];
  return (
    <div className="border-t border-hairline pt-3">
      <div className="text-xs font-medium text-foreground" id="agent-failover-log">
        Failover log
      </div>
      <p className="text-xs text-muted-foreground">The last 30 days, on {thisComputer}.</p>
      {error && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {error}
        </p>
      )}
      {entries && entries.length === 0 && <p className="mt-1 text-xs text-faint">No automatic agent switches yet.</p>}
      {shown.length > 0 && (
        <ol aria-labelledby="agent-failover-log" className="mt-2 flex flex-col gap-1.5 text-xs">
          {shown.map((entry) => (
            <li key={`${entry.at}:${entry.fromTabId}:${entry.outcome}`} className="min-w-0">
              <div className="flex gap-2">
                <span className="min-w-0 flex-1 truncate">{failoverLogLine(entry)}</span>
                <time className="shrink-0 tabular-nums text-faint" dateTime={new Date(entry.at).toISOString()}>
                  {new Date(entry.at).toLocaleString(undefined, {
                    day: "numeric",
                    month: "short",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </div>
              <p className="truncate text-muted-foreground" title={entry.reason}>
                {entry.title?.trim() || entry.sessionId} · {entry.reason}
              </p>
            </li>
          ))}
        </ol>
      )}
      {entries && entries.length > LOG_SHOWN && (
        <Button size="xs" variant="ghost" className="mt-1" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Show fewer" : `Show all ${entries.length}`}
        </Button>
      )}
    </div>
  );
}
