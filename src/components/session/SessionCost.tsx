import { useEffect, useMemo, useRef, useState } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover } from "radix-ui";
import { invoke } from "@tauri-apps/api/core";
import { BarChart3, Gauge, Terminal } from "@/icons";
import { agentName } from "@/components/AgentMark";
import { checkAgentReadiness } from "@/lib/agentReadiness";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { modelLabel } from "@/lib/models";
import { upsertSession } from "@/lib/sessions";
import { openStatsSettings } from "@/lib/settingsLinks";
import { useStatus } from "@/lib/status";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import type { UsageWindow } from "@/lib/api";
import type { RuntimeSessionUsage } from "@terminalx/portable/workspace";
import type { ModelUsage, SessionEntry, SessionUsageReport, UsageTotals } from "@/types/session";

/**
 * The session's estimated cost in its header, with its tokens by model in a
 * popover (PRO-273, design 18.06). Behind Settings → Experimental → Session
 * cost. The totals are the agents' own usage records, priced by the same
 * table as Stats & Usage; on a subscription login nothing is billed per
 * token, so the figure is labelled API-equivalent there.
 */

/** Which agent a model id belongs to, for its label and its dot. */
export function modelAgent(model: string): "claude" | "codex" {
  return model.toLowerCase().startsWith("claude") ? "claude" : "codex";
}

export function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
}

export function formatCost(value: number | null): string {
  if (value == null) return "—";
  if (value > 0 && value < 0.01) return "< $0.01";
  return value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(2)}`;
}

/** Sum rows the way the runtime does (`session_usage::total`): priced models' cost, `null` with tokens and no price at all. */
export function totals(rows: readonly ModelUsage[]): UsageTotals {
  const sum: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, unpricedModels: [] };
  let priced = false;
  let tokens = false;
  for (const row of rows) {
    sum.inputTokens += row.inputTokens;
    sum.outputTokens += row.outputTokens;
    sum.cacheReadTokens += row.cacheReadTokens;
    sum.cacheWriteTokens += row.cacheWriteTokens;
    tokens ||= row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens > 0;
    if (row.costUsd == null) {
      if (!sum.unpricedModels.includes(row.model)) sum.unpricedModels.push(row.model);
    } else {
      sum.costUsd = (sum.costUsd ?? 0) + row.costUsd;
      priced = true;
    }
  }
  if (!priced && tokens) sum.costUsd = null;
  return sum;
}

/** A session's models merged across its tabs, costliest first, as the runtime reports them. */
export function sessionModels(session: SessionEntry): ModelUsage[] {
  const merged = new Map<string, ModelUsage>();
  for (const row of session.tabs.flatMap((tab) => tab.usage?.models ?? [])) {
    const held = merged.get(row.model);
    if (!held) {
      merged.set(row.model, { ...row });
      continue;
    }
    held.inputTokens += row.inputTokens;
    held.outputTokens += row.outputTokens;
    held.cacheReadTokens += row.cacheReadTokens;
    held.cacheWriteTokens += row.cacheWriteTokens;
    held.costUsd = held.costUsd == null || row.costUsd == null ? null : held.costUsd + row.costUsd;
  }
  return [...merged.values()].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || a.model.localeCompare(b.model));
}

type Billing = "subscription" | "api" | "unknown";

/** What the figure means for these agents' logins: none billed per token, all billed, or not known. */
export function billingOf(methods: readonly (string | null | undefined)[]): Billing {
  if (!methods.length) return "unknown";
  const kinds = methods.map((method) => method === "Claude account" || method === "ChatGPT account" ? "subscription" : method === "API key" ? "api" : "unknown");
  return kinds.every((kind) => kind === kinds[0]) ? kinds[0] : "unknown";
}

const SUBTITLE: Record<Billing, string> = {
  subscription: "subscriptions · nothing billed per token",
  api: "API key · billed per token",
  unknown: "at API list prices",
};

const COLUMNS = { gridTemplateColumns: "minmax(0,1fr) 48px 48px 56px 54px" };

function windowName(window: UsageWindow): string {
  const kind = window.key === "five_hour" || (window.windowMinutes != null && Math.abs(window.windowMinutes - 300) <= 1) ? "5h"
    : window.key === "seven_day" || window.key === "weekly" ? "weekly" : window.label;
  return `${agentName(window.agent)} · ${kind}`;
}

export function resetLabel(resetsAt: number, now: number): string {
  const at = new Date(resetsAt);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return `resets ${sameDay ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : at.toLocaleDateString([], { weekday: "short" })}`;
}

function WindowRow({ window, now }: { window: UsageWindow; now: number }) {
  const percent = Math.max(0, Math.min(100, Math.round(window.usedPercent)));
  return <div className="flex items-center gap-2" data-testid="session-usage-window">
    <span className="w-[104px] shrink-0 truncate text-muted-foreground">{windowName(window)}</span>
    <span className="h-1 flex-1 overflow-hidden rounded-full bg-veil-strong"><span className="block h-1 bg-accent" style={{ width: `${percent}%` }} /></span>
    <span className="w-9 text-right font-mono tabular-nums">{percent}%</span>
    <span className="w-[76px] text-right text-faint">{window.resetsAt != null && window.resetsAt > now ? resetLabel(window.resetsAt, now) : window.stale ? "last known" : ""}</span>
  </div>;
}

/**
 * A machine session's usage (PRO-408): its agents ran on the machine, so how
 * each signs in, the usage windows and the command are the machine's.
 * `answer` is its last `session.usage`, `null` until one arrives.
 */
export interface MachineUsage {
  name: string;
  /** Whether the remote runtime is a paired machine or a cloud workspace. */
  kind?: "machine" | "cloud";
  /** The session's id on the machine, which its `terminalx` names it by. */
  sessionId: string;
  generation: string;
  /** Reads `session.usage` on the machine; `null` while it is not connected. */
  read: (() => Promise<RuntimeSessionUsage>) | null;
}

function UsagePopover({ session, models, total, onClose, machine }: { session: SessionEntry; models: ModelUsage[]; total: UsageTotals; onClose: () => void; machine?: { name: string; kind?: "machine" | "cloud"; sessionId: string; answer: RuntimeSessionUsage | null } }) {
  const { usage } = useStatus();
  const agents = useMemo(() => [...new Set(models.map((row) => modelAgent(row.model)))], [models]);
  const [localMethods, setMethods] = useState<(string | null | undefined)[] | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    // A machine's agents sign in there: this computer's logins say nothing of them.
    if (machine) return;
    let live = true;
    void Promise.all(agents.map((agent) => checkAgentReadiness(agent).then((answer) => answer.loginMethod))).then((found) => { if (live) setMethods(found); });
    return () => { live = false; };
  }, [agents, !!machine]); // eslint-disable-line react-hooks/exhaustive-deps
  const methods = machine ? (machine.answer ? agents.map((agent) => machine.answer!.loginMethods[agent] ?? null) : null) : localMethods;
  const billing = methods ? billingOf(methods) : "unknown";
  const now = Date.now();
  const windows = (machine ? (machine.answer?.windows ?? []) as UsageWindow[] : usage.windows).filter((window) => agents.includes(window.agent as "claude" | "codex"));
  const tabs = session.tabs.filter((tab) => tab.usage?.models.length);
  const command = `terminalx sessions usage ${machine ? machine.sessionId : session.id} --json`;
  const where = machine ? `${machine.kind === "cloud" ? "in" : "on"} ${machine.name}` : null;
  return <>
    <div className="flex items-center gap-2 px-3.5 pt-3 pb-2.5 text-body">
      <span className="shrink-0 whitespace-nowrap font-medium">Session usage</span>
      <span className="truncate text-support text-faint" data-testid="session-usage-billing">{SUBTITLE[billing]}</span>
      <span className="ml-auto shrink-0 text-right leading-4">
        <span className="font-mono text-code font-semibold tabular-nums" data-testid="session-usage-total">{formatCost(total.costUsd)}</span>
        <span className="block text-support text-faint">{billing === "subscription" ? "API-equivalent" : "estimate"}</span>
      </span>
    </div>
    <div className="mx-3 rounded-lg bg-(--surface-raised)" role="table" aria-label="Tokens by model">
      <div role="row" className="grid h-7 items-center gap-x-3 border-b border-hairline px-3 text-support font-medium text-faint" style={COLUMNS}>
        <span role="columnheader">Model</span><span role="columnheader" className="text-right">In</span><span role="columnheader" className="text-right">Out</span><span role="columnheader" className="text-right">Cache</span><span role="columnheader" className="text-right">Cost</span>
      </div>
      {models.map((row) => <div key={row.model} role="row" className="grid h-8 items-center gap-x-3 border-b border-hairline px-3 font-mono text-code last:border-b-0" style={COLUMNS} data-testid="session-usage-model">
        <span role="cell" className="flex min-w-0 items-center gap-1.5 font-sans" title={row.model}>
          <span className={cn("size-1.5 shrink-0 rounded-full", modelAgent(row.model) === "claude" ? "bg-(--accent-add)" : "bg-accent")} />
          <span className="truncate">{modelLabel(modelAgent(row.model), row.model)}</span>
        </span>
        <span role="cell" className="text-right text-muted-foreground" title={`${row.inputTokens.toLocaleString()} uncached input tokens`}>{formatTokens(row.inputTokens)}</span>
        <span role="cell" className="text-right text-muted-foreground" title={`${row.outputTokens.toLocaleString()} output tokens`}>{formatTokens(row.outputTokens)}</span>
        <span role="cell" className="text-right text-muted-foreground" title={`${row.cacheReadTokens.toLocaleString()} read from cache · ${row.cacheWriteTokens.toLocaleString()} written to cache`}>{formatTokens(row.cacheReadTokens + row.cacheWriteTokens)}</span>
        <span role="cell" className={cn("text-right", row.costUsd == null ? "text-faint" : "text-foreground")} title={row.costUsd == null ? "No price for this model: its tokens are counted, its cost is not" : undefined}>{formatCost(row.costUsd)}</span>
      </div>)}
    </div>
    {(tabs.length > 1 || total.unpricedModels.length > 0) && <div className="grid gap-1.5 px-3.5 py-2.5 text-body">
      {tabs.length > 1 && tabs.map((tab) => <div key={tab.id} className="flex items-center gap-2" data-testid="session-usage-tab">
        <span className="min-w-0 truncate text-muted-foreground">Tab “{tab.title || agentName(tab.harness)}”</span>
        <span className="ml-auto font-mono tabular-nums">{formatCost(totals(tab.usage!.models).costUsd)}</span>
      </div>)}
      {total.unpricedModels.length > 0 && <p className="text-support text-faint">No price for {total.unpricedModels.join(", ")}: its tokens are counted, its cost is not.</p>}
    </div>}
    {windows.length > 0 && <div className="grid gap-2 border-t border-hairline px-3.5 py-2.5 text-body">
      <div className="text-support font-medium text-faint">Usage windows</div>
      {windows.map((window) => <WindowRow key={`${window.agent}:${window.key}`} window={window} now={now} />)}
    </div>}
    <div className="flex h-10 items-center gap-2 border-t border-hairline px-3.5 text-support text-muted-foreground">
      <button type="button" className="flex min-w-0 items-center gap-2 hover:text-foreground"
        title={copied ? "Copied" : where ? `Copy ${command}, to run ${where}` : `Copy ${command}`}
        aria-label={copied ? "Copied" : where ? `Copy ${command}, to run ${where}` : `Copy ${command}`} onClick={() => void copyText(command).then(() => setCopied(true))}>
        <Terminal className="size-[13px] shrink-0" />
        <span className="truncate font-mono text-code">terminalx sessions usage</span>
        {where && <span className="shrink-0 truncate text-support text-faint" data-testid="session-usage-where">{where}</span>}
      </button>
      {/* Stats counts this computer's sessions; a machine's are counted on the machine. */}
      {!machine && <button type="button" className="ml-auto flex shrink-0 items-center gap-1.5 hover:text-foreground" onClick={() => { onClose(); openStatsSettings(); }}>
        <BarChart3 className="size-[13px]" />Open usage
      </button>}
    </div>
  </>;
}

/** Read the session's totals again and take the session as it is now. */
async function refresh(sessionId: string): Promise<SessionUsageReport | null> {
  try {
    const answer = await invoke<{ usage: SessionUsageReport; session: SessionEntry }>("session_usage", { sessionId });
    if (answer?.session) upsertSession(answer.session);
    return answer?.usage ?? null;
  } catch {
    return null;
  }
}

/**
 * `machine`: a machine session's (PRO-408). Its tabs' totals come with the
 * machine's session list; reading them again, how its agents sign in and its
 * usage windows are asked of the machine, which tells the list when they move.
 */
export function SessionCost({ session, className, machine }: { session: SessionEntry; className?: string; machine?: MachineUsage }) {
  const settings = useExperimentalSettings();
  const enabled = settings?.showSessionCost === true;
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<{ sessionId: string; usage: RuntimeSessionUsage } | null>(null);
  const read = machine?.read ?? null;
  const machineSession = machine?.sessionId ?? null;
  const generation = machine?.generation;
  const readable = !machine || !!read;
  const readKey = JSON.stringify([session.id, generation, readable]);
  const currentReadKey = useRef(readKey);
  currentReadKey.current = readKey;
  const machineAnswer = answer?.sessionId === session.id ? answer.usage : null;
  const usageSession = useMemo(() => {
    if (!machineAnswer) return session;
    const refreshed = new Map(machineAnswer.usage.tabs.map((tab) => [tab.tabId, tab]));
    return { ...session, tabs: session.tabs.map((tab) => {
      const usage = refreshed.get(tab.id);
      // Turn-end updates from the session list can arrive after this refresh.
      if (!usage || (tab.usage && tab.usage.updated >= usage.updated)) return tab;
      return { ...tab, usage: { models: usage.models, updated: usage.updated } };
    }) };
  }, [session, machineAnswer]);
  const models = useMemo(() => sessionModels(usageSession), [usageSession]);
  const total = useMemo(() => totals(models), [models]);
  const latestRequest = useRef(0);
  const reread = async () => {
    if (machine) {
      if (!read) return false;
      const request = ++latestRequest.current;
      try {
        const usage = await read();
        if (request !== latestRequest.current || currentReadKey.current !== readKey || usage.usage.sessionId !== machineSession) return false;
        setAnswer({ sessionId: session.id, usage });
        return true;
      } catch {
        return false;
      }
    }
    return (await refresh(session.id)) !== null;
  };
  const latestReread = useRef(reread);
  latestReread.current = reread;
  // A session last worked on before totals were kept has none until its next
  // turn: backfill so the header is not empty in the meantime.
  const backfilled = useRef<string | null>(null);
  // A machine's tab names no conversation here: one that has messages is one the machine may have totals for.
  const unread = session.tabs.some((tab) => machine ? tab.hasMessages : tab.providerSessionId) && session.tabs.every((tab) => !tab.usage);
  const remote = !!machine;
  useEffect(() => {
    if (!enabled || !unread || !readable || backfilled.current === session.id) return;
    if (!remote) {
      backfilled.current = session.id;
      void latestReread.current();
      return;
    }
    let canceled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const backfill = async (canRetry: boolean) => {
      const read = await latestReread.current();
      if (canceled) return;
      if (read) backfilled.current = session.id;
      else if (canRetry) retry = setTimeout(() => void backfill(false), 1_000);
    };
    // Retry a transient timeout once on this connection. A new connection
    // gets its own attempt if there still is no successful read.
    void backfill(true);
    return () => {
      canceled = true;
      clearTimeout(retry);
    };
  }, [enabled, unread, readable, session.id, generation, remote]);
  // Read again once each time the popover opens. Keyed on `open` alone: the
  // caller's `read` is a new function on every render, and on a machine each
  // read re-reads every tab's transcripts there, whose move renders this
  // again (PRO-408 review).
  useEffect(() => {
    if (open) void latestReread.current();
  }, [open, session.id]);
  // Refresh remote session usage automatically whenever a tab finishes a turn
  // (e.g. turns 2, 3, … on cloud workspaces where `AgentTabInfo` does not carry `tab.usage`, C5).
  const tabStatusesKey = session.tabs.map((tab) => `${tab.id}:${tab.status}`).join(",");
  const prevTabStatuses = useRef<{ sessionId: string; statuses: Map<string, string> }>({ sessionId: session.id, statuses: new Map() });
  useEffect(() => {
    const prev = prevTabStatuses.current.sessionId === session.id ? prevTabStatuses.current.statuses : new Map<string, string>();
    const next = new Map<string, string>();
    let completedTurn = false;
    for (const tab of session.tabs) {
      next.set(tab.id, tab.status);
      const before = prev.get(tab.id);
      if ((before === "in_progress" || before === "waiting") && (tab.status === "idle" || tab.status === "completed")) {
        completedTurn = true;
      }
    }
    prevTabStatuses.current = { sessionId: session.id, statuses: next };
    if (completedTurn && remote && enabled && readable) {
      void latestReread.current();
    }
  }, [tabStatusesKey, session.id, remote, enabled, readable]);
  if (!enabled || !models.length) return null;
  // A cost that leaves models out says so: "+" for the tokens it could not price.
  const partial = total.costUsd != null && total.unpricedModels.length > 0;
  const label = total.costUsd == null ? "≈ —" : `≈ ${formatCost(total.costUsd)}${partial ? "+" : ""}`;
  const unpricedNote = `no price for ${total.unpricedModels.join(", ")}`;
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <button
        type="button"
        aria-label={total.costUsd == null ? "Session usage: no price for its models" : `Session usage: estimated ${formatCost(total.costUsd)}${partial ? ` and more: ${unpricedNote}` : ""}`}
        title={partial ? `Estimated session cost, without the models that have no price (${total.unpricedModels.join(", ")})` : "Estimated session cost"}
        className={cn("flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 font-mono text-code text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline focus-visible:outline-ring", className)}
        data-testid="session-cost"
      >
        <Gauge className="size-3 text-muted-foreground" />
        {label}
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly} side="bottom" align="start" sideOffset={6} collisionPadding={12} sticky="always" aria-label="Session usage"
        className="z-(--z-menu) w-[400px] max-w-[calc(100vw-24px)] max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] overflow-y-auto overscroll-contain scrollbar-thin rounded-xl border border-hairline bg-popover text-body text-popover-foreground shadow-surface outline-none">
        <UsagePopover session={usageSession} models={models} total={total} onClose={() => setOpen(false)}
          machine={machine ? { name: machine.name, kind: machine.kind, sessionId: machine.sessionId, answer: machineAnswer } : undefined} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
