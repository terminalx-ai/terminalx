import { agentName } from "@terminalx/portable/agentMarks";
import type { AccountQuotaSummary, QuotaWindowInfo, StatsDailyBucket, StatusQuotasResult } from "./phase4-types";

/**
 * What is left of each agent's limits, in the words the phone shows. The
 * computer says how much is used; a person asks how much is left.
 */

/** The computer's own rule (`STALE_MS`, `status/usage.rs`): a window not read for this long is the last known one. */
const STALE_MS = 30 * 60_000;

/** How near a limit is: the thresholds of every meter on the phone. */
export type Pressure = "plain" | "warning" | "danger";

/** By the share in use, 0 to 100. */
export function pressureOf(used: number): Pressure {
  return used >= 98 ? "danger" : used >= 80 ? "warning" : "plain";
}

export interface LimitRow {
  key: string;
  /** "5 hours", "Weekly", "Weekly, Opus". */
  name: string;
  /** Percent left, or null where the window has ended and nothing says what the next one holds. */
  left: number | null;
  pressure: Pressure;
  resetsAt: number | null;
  /** When it was read, where that is long enough ago to say. */
  readAt: number | null;
}

export interface AgentLimits {
  id: string;
  agent: string;
  /** "Claude". */
  name: string;
  /** Whose limits they are, where that says more than the agent's name. */
  account: string | null;
  rows: LimitRow[];
  error: string | null;
  unavailable: boolean;
}

export interface TightestLimit extends LimitRow {
  agent: string;
  agentName: string;
  left: number;
}

/** The computer's short name for a window, in words. */
export function windowName(window: Pick<QuotaWindowInfo, "key" | "label" | "windowMinutes">): string {
  const label = window.label.trim();
  const bare = label.toLowerCase();
  if (window.key === "five_hour" || bare === "5h") return "5 hours";
  if (window.key === "seven_day" || window.key === "weekly" || bare === "7d" || bare === "weekly") return "Weekly";
  const scoped = label.replace(/^7d\s+/i, "").replace(/\b5h\b/, "5 hours");
  return window.windowMinutes === 10_080 && !/week/i.test(scoped) ? `Weekly, ${scoped}` : scoped;
}

/** Past its reset, none of a window's use still counts, unless the computer read it again since (#772). */
function ended(window: QuotaWindowInfo, now: number): boolean {
  if (window.resetsAt === null || window.resetsAt > now) return false;
  return window.stale || window.updatedAt < window.resetsAt || now - window.updatedAt >= STALE_MS;
}

function rowOf(window: QuotaWindowInfo, now: number): LimitRow {
  const over = ended(window, now);
  const used = Math.max(0, Math.min(100, window.usedPercent));
  return {
    key: window.key,
    name: windowName(window),
    left: over ? null : Math.round(100 - used),
    pressure: over ? "plain" : pressureOf(used),
    resetsAt: window.resetsAt !== null && window.resetsAt > now ? window.resetsAt : null,
    readAt: !over && (window.stale || now - window.updatedAt >= STALE_MS) ? window.updatedAt : null,
  };
}

/** One entry for each account, or for each agent on a computer that does not tell accounts apart. */
export function agentLimits(quotas: StatusQuotasResult | null, now: number): AgentLimits[] {
  if (!quotas) return [];
  const accounts: Pick<AccountQuotaSummary, "agent" | "accountId" | "label" | "windows" | "error" | "unavailable">[] = quotas.accounts.length
    ? quotas.accounts
    : [...new Set(quotas.windows.map((window) => window.agent))].map((agent) => ({
        agent, accountId: agent, label: "", windows: quotas.windows.filter((window) => window.agent === agent), error: null, unavailable: false,
      }));
  const perAgent = new Map<string, number>();
  for (const { agent } of accounts) perAgent.set(agent, (perAgent.get(agent) ?? 0) + 1);
  return accounts.map((account) => {
    const name = agentName(account.agent);
    const label = account.label.trim();
    // "Local" is the computer's word for the one account it is signed in to: with no other, it tells nothing.
    const says = label && label.toLowerCase() !== name.toLowerCase() && !(perAgent.get(account.agent) === 1 && /^(local|antigravity pool)$/i.test(label));
    return {
      id: `${account.agent}:${account.accountId}`,
      agent: account.agent,
      name,
      account: says ? label : null,
      rows: account.windows.map((window) => rowOf(window, now)),
      error: account.error,
      unavailable: account.unavailable,
    };
  });
}

/** The limit that ends the work first: the one with the least left. Null when no limit is known. */
export function tightestLimit(limits: readonly AgentLimits[]): TightestLimit | null {
  let found: TightestLimit | null = null;
  for (const entry of limits) {
    for (const row of entry.rows) {
      if (row.left !== null && (!found || row.left < found.left)) found = { ...row, left: row.left, agent: entry.agent, agentName: entry.name };
    }
  }
  return found;
}

/** "Claude’s 5-hour limit", "Codex’s weekly limit". */
export function limitPhrase(limit: TightestLimit): string {
  const window = limit.name === "5 hours" ? "5-hour limit" : limit.name === "Weekly" ? "weekly limit" : `${limit.name} limit`;
  return `${limit.agentName}’s ${window}`;
}

export interface WeekOfUse {
  days: { day: string; tokens: number }[];
  tokens: number;
  /** At list prices; null where the computer does not say what each day cost. */
  cost: number | null;
}

/** The seven days that end on `lastDay`, those without any use included: the computer only lists the others. */
export function lastSevenDays(daily: readonly StatsDailyBucket[], lastDay: string): WeekOfUse | null {
  const end = Date.parse(`${lastDay}T00:00:00Z`);
  if (Number.isNaN(end)) return null;
  const byDay = new Map(daily.map((entry) => [entry.day, entry]));
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(end - (6 - index) * 86_400_000).toISOString().slice(0, 10);
    return { day, entry: byDay.get(day) };
  });
  const used = days.flatMap(({ entry }) => (entry && entry.totalTokens > 0 ? [entry] : []));
  const priced = used.flatMap((entry) => (typeof entry.estimatedCostUsd === "number" ? [entry.estimatedCostUsd] : []));
  return {
    days: days.map(({ day, entry }) => ({ day, tokens: entry?.totalTokens ?? 0 })),
    tokens: used.reduce((sum, entry) => sum + entry.totalTokens, 0),
    cost: priced.length ? priced.reduce((sum, cost) => sum + cost, 0) : null,
  };
}
