import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { RefreshCw } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { RegisteredSetting } from "@/components/settings/settingsRegistry";
import { SettingsHeaderActions } from "@/components/settings/settingsHeaderActions";
import { Button } from "@/components/ui/button";
import { Facts, Notice, Row, Rows, Section } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { accountUsageNotice, usageByAgent, windowIsStale, type AccountUsage } from "@/lib/accountUsage";
import type { AppStats, ProviderUsage, StatsUsageSnapshot } from "@/lib/api";
import { formatAgentTime, formatCost, formatTokens, heatmapDays } from "@/lib/stats";
import { statsUsageStore } from "@/lib/statsUsageStore";
import { useStatus } from "@/lib/status";
import { formatResetCountdown, useCountdownNow } from "@/lib/statusTime";

/**
 * Settings → Usage & usage (PRO-463, design 09.44): the activity totals, each account's usage limits and the
 * local usage analytics. Settings draws the page's title and description; Refresh sits beside them.
 */
export function StatsUsageView() {
  const { snapshot, activity: currentActivity, refreshing: loading, error, activityError, initialized } = useSyncExternalStore(
    statsUsageStore.subscribe, statsUsageStore.getSnapshot,
  );
  const activity = currentActivity ?? snapshot?.app;
  const activityNotice = activityError ?? activity?.accountingError;
  // Reading again can fix a failed read, never an accounting notice: the
  // runtime takes back a held lease, or retries a save, by itself (#767).
  const retryable = Boolean(error || activityError);
  const nothingYet = Boolean(snapshot && activity && !activity.agentsSpawned && !activity.prsCreated && !snapshot.totalTokens && !snapshot.discoveryWarnings?.length);
  const load = statsUsageStore.refresh;
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="@container/page flex flex-col gap-8">
      <SettingsHeaderActions>
        <span role="status" aria-live="polite" className="self-center text-support text-muted-foreground empty:hidden">
          {loading ? "Refreshing…" : ""}
        </span>
        <Button variant="secondary" size="sm" aria-label="Refresh local analytics" disabled={loading} onClick={() => void load()}>
          {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh
        </Button>
      </SettingsHeaderActions>

      {(error || activityNotice) && (
        <Notice tone="failed" action={retryable && <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>Try again</Button>}>
          {error && <p>{`Could not ${snapshot ? "refresh" : "read"} local usage: ${error.replace(/[.\s]+$/, "")}.${snapshot ? " What was read before stays below." : ""}`}</p>}
          {activityNotice && <p>{activityNotice}</p>}
        </Notice>
      )}
      <RegisteredSetting setting="stats.activity">
        <section aria-label="Activity" className="outline-none empty:hidden">
          {activity && <ActivityWords activity={activity} />}
        </section>
      </RegisteredSetting>
      <RegisteredSetting setting="stats.accountLimits">
        <div className="outline-none empty:hidden"><AccountsUsage /></div>
      </RegisteredSetting>
      <RegisteredSetting setting="stats.analytics">
        <section aria-label="Usage analytics" className="outline-none empty:hidden">
          {snapshot && !nothingYet && <LastMonth snapshot={snapshot} saved={error ? "failed" : loading ? "reading" : null} />}
          {!snapshot && initialized && loading ? <LoadingState /> : null}
        </section>
      </RegisteredSetting>
    </div>
  );
}

/** A number inside a sentence. */
const Said = ({ children }: { children: ReactNode }) => <strong className="font-semibold text-foreground tabular-nums">{children}</strong>;

function ActivityWords({ activity }: { activity: AppStats }) {
  if (!activity.agentsSpawned && !activity.prsCreated) return <p className="text-body text-muted-foreground">Nothing has run here yet. This counts from the first session on.</p>;
  return (
    <p className="max-w-[60ch] text-base leading-relaxed text-muted-foreground">
      {activity.trackingSince ? `Since ${formatDate(activity.trackingSince)}` : "Up to now"} your agents were set to work <Said>{activity.agentsSpawned.toLocaleString()}</Said> {activity.agentsSpawned === 1 ? "time" : "times"}, worked for <Said>{formatAgentTime(activity.agentTimeMs)}</Said>
      {activity.prsCreated > 0 ? <> and opened <Said>{activity.prsCreated.toLocaleString()}</Said> pull {activity.prsCreated === 1 ? "request" : "requests"}.</> : "."}
    </p>
  );
}

/** Each subscription account's windows under its label (#980); nothing with one account per agent. */
function AccountsUsage() {
  const { usage } = useStatus();
  const groups = usageByAgent(usage);
  const now = useCountdownNow(groups.flatMap((group) => group.accounts.flatMap((account) => account.windows.flatMap((window) => [window.resetsAt, window.updatedAt + 30 * 60_000]))));
  if (!groups.length) return null;
  return (
    <Section title="Usage limits by account">
      <div className="flex flex-col gap-5">
        {groups.map((group) => (
          <div key={group.agent}>
            <h3 className="mb-2 flex items-center gap-2 text-body font-medium text-muted-foreground"><AgentMark id={group.agent} className="size-3.5" decorative /> {agentName(group.agent)}</h3>
            <div className="grid gap-x-8 gap-y-5 @min-[600px]/page:grid-cols-2">
              {group.accounts.map((account) => <AccountLimits key={account.accountId} account={account} now={now} />)}
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

function AccountLimits({ account, now }: { account: AccountUsage; now: number }) {
  const notice = accountUsageNotice(account);
  return (
    <article className="min-w-0" aria-label={account.label}>
      <h4 className="truncate text-body font-medium" title={account.label}>{account.label}</h4>
      {notice && <p className="mt-1 text-support text-muted-foreground">{notice}</p>}
      {account.windows.map((window) => {
        const used = Math.min(100, Math.max(0, window.usedPercent));
        return (
          <div key={window.key} className="mt-2 text-body">
            <div className="flex justify-between gap-3">
              <span className="text-muted-foreground">{window.label}{window.resetsAt != null && <span className="text-faint"> · {window.resetsAt <= now ? "Window expired; awaiting update" : `resets ${formatResetCountdown(window.resetsAt, now, "")}`}</span>}</span>
              <span className="shrink-0 tabular-nums">{Math.round(window.usedPercent)}% used{windowIsStale(window, now) ? ", last known" : ""}</span>
            </div>
            <div aria-hidden className="mt-1.5 h-1 overflow-hidden rounded-full bg-(--control)">
              <div className={used >= 90 ? "h-full rounded-full bg-warning" : "h-full rounded-full bg-foreground"} style={{ width: `${used}%` }} />
            </div>
          </div>
        );
      })}
    </article>
  );
}

function LoadingState() {
  return (
    <div className="flex items-start gap-3 py-6 text-body text-muted-foreground" aria-busy="true">
      <ProcessingMark decorative className="mt-0.5 size-4 text-faint" />
      <div>
        <p>Reading local transcripts…</p>
        <p className="text-support text-faint">The first time can take a moment. After that you see what was read last while it is read again.</p>
      </div>
    </div>
  );
}

/** Thirty days: what they came to in a sentence, when it was in one chart, and which agent it went to. */
function LastMonth({ snapshot, saved }: { snapshot: StatsUsageSnapshot; saved: "failed" | "reading" | null }) {
  const days = useMemo(() => heatmapDays(snapshot.daily, snapshot.rangeEnd ? new Date(`${snapshot.rangeEnd}T12:00:00`) : new Date(snapshot.updatedAt), 30), [snapshot.daily, snapshot.updatedAt, snapshot.rangeEnd]);
  const partial = snapshot.hasPartialCost || !!snapshot.discoveryWarnings?.length;
  const providers = snapshot.providers.filter((provider) => provider.enabled && provider.hasData).sort((a, b) => b.totalTokens - a.totalTokens);
  const uncounted = snapshot.providers.filter((provider) => !provider.enabled).map((provider) => provider.label);
  return (
    <Section title="The last 30 days" note={`Read ${formatTimestamp(snapshot.updatedAt)}${saved === "failed" ? "; reading it again did not work" : ""}`}>
      {!!snapshot.discoveryWarnings?.length && (
        <Notice tone="attention" title="Some worktrees could not be found, so this is not everything" className="mb-4">
          {snapshot.discoveryWarnings.map((warning) => <p key={warning}>{warning}</p>)}
        </Notice>
      )}
      <p className="max-w-[60ch] text-base leading-relaxed text-muted-foreground">
        {snapshot.totalTokens > 0 ? <>
          <Said>{formatTokens(snapshot.totalTokens)}</Said> tokens on <Said>{snapshot.activeDays}</Said> {snapshot.activeDays === 1 ? "day" : "days"}
          {snapshot.estimatedCostUsd != null
            ? <>, {partial ? "at least" : "about"} <Said>{formatCost(snapshot.estimatedCostUsd)}</Said> at list prices.</>
            : <>. What it would cost at list prices is not known.</>}
          {snapshot.cacheShare != null && snapshot.cacheShare > 0 && <> <Said>{Math.round(snapshot.cacheShare * 100)}%</Said> came from the cache, which costs the least.</>}
        </> : "No agent used any tokens in these days."}
      </p>
      {snapshot.totalTokens > 0 && <DayBars days={days} />}
      {providers.length > 0 && (
        <Rows label="Agents" className="mt-5">
          {providers.map((provider) => <ProviderRow key={provider.id} provider={provider} partial={provider.hasPartialCost || !!snapshot.discoveryWarnings?.length} />)}
        </Rows>
      )}
      <Section fold title="How this is counted" className="mt-6">
        <Facts
          className="text-body"
          facts={[
            { label: "New input", value: `${formatTokens(snapshot.newInputTokens)} tokens` },
            { label: "Output", value: `${formatTokens(snapshot.outputTokens)} tokens, ${formatTokens(snapshot.reasoningTokens)} of them reasoning` },
            { label: "From cache", value: `${formatTokens(snapshot.cacheTokens)} tokens` },
          ]}
        />
        <div className="mt-4 flex max-w-[70ch] flex-col gap-2 text-support text-muted-foreground">
          <p>The 30 days are {formatDate(snapshot.rangeStart ?? days[0].day)} to {formatDate(snapshot.rangeEnd ?? days[days.length - 1].day)}, in the projects and worktrees TerminalX knows. Tokens are read from the agents’ own histories on this computer. Deleting a history does not take back what was counted; what was deleted before it was counted is lost.</p>
          <p>Dollars are the standard API prices, not your bill: subscriptions, discounts and taxes are not in them. Older Claude cache writes that do not say how long they last are taken as five minutes.{snapshot.hasPartialCost && " Use of a model whose price is not known is in the tokens and not in the dollars."}</p>
          <p>“Set to work” counts every start of work, also another turn in the same conversation. Working time leaves out waiting. Pull requests are those of branches TerminalX followed, merged and closed ones too.</p>
          {uncounted.length > 0 && <p>{uncounted.join(" and ")} cannot be counted yet.</p>}
        </div>
      </Section>
    </Section>
  );
}

/** One bar a day. The busiest is named, so the height of the others means something. */
function DayBars({ days }: { days: ReturnType<typeof heatmapDays> }) {
  const most = days.reduce((best, day) => (day.totalTokens > best.totalTokens ? day : best), days[0]);
  const at = days.indexOf(most);
  return (
    <figure className="mt-5" aria-label={`Tokens a day. The busiest was ${formatDate(most.day)} with ${formatTokens(most.totalTokens)}.`}>
      <div aria-hidden className="relative h-4 text-support text-muted-foreground">
        <span className="absolute whitespace-nowrap" style={at > days.length / 2 ? { right: `${((days.length - 1 - at) / days.length) * 100}%` } : { left: `${(at / days.length) * 100}%` }}>{shortDate(most.day)}, {formatTokens(most.totalTokens)}</span>
      </div>
      <div aria-hidden className="mt-1 flex h-24 items-end gap-0.5 border-b border-hairline-strong">
        {days.map((day) => (
          <span key={day.day} title={`${formatDate(day.day)}: ${day.totalTokens.toLocaleString()} tokens`} className="group/day flex h-full min-w-0 flex-1 items-end">
            <span className={day === most ? "w-full rounded-t-[3px] bg-foreground" : "w-full rounded-t-[3px] bg-muted-foreground/45 group-hover/day:bg-foreground"} style={{ height: day.totalTokens > 0 ? `max(2px, ${(day.totalTokens / Math.max(1, most.totalTokens)) * 100}%)` : 0 }} />
          </span>
        ))}
      </div>
      <figcaption className="mt-1.5 flex justify-between text-support text-faint"><span>{shortDate(days[0].day)}</span><span>{shortDate(days[days.length - 1].day)}</span></figcaption>
    </figure>
  );
}

function ProviderRow({ provider, partial }: { provider: ProviderUsage; partial: boolean }) {
  return (
    <Row
      lead={<AgentMark id={provider.id} className="size-4" decorative />}
      title={provider.label}
      note={[`${provider.sessions.toLocaleString()} ${provider.sessions === 1 ? "session" : "sessions"}`, provider.lastModel && `last with ${provider.lastModel}`, provider.lastProject && `in ${provider.lastProject}`].filter(Boolean).join(" ")}
      meta={<span className="text-end text-muted-foreground"><span className="block text-foreground">{formatTokens(provider.totalTokens)} tokens</span>{provider.estimatedCostUsd == null ? "price not known" : `${partial ? "at least" : "about"} ${formatCost(provider.estimatedCostUsd)}`}</span>}
    >
      {provider.hasPartialCost && !!provider.unpricedModels?.length && <p className="-mt-1.5 ps-7 text-support text-muted-foreground">Without a known price: {provider.unpricedModels.join(", ")}</p>}
    </Row>
  );
}

function formatDate(value: string): string {
  const date = value.length === 10 ? new Date(`${value}T00:00:00`) : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function shortDate(value?: string): string {
  if (!value) return "";
  const date = new Date(`${value}T00:00:00`);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatTimestamp(value: number): string {
  return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
