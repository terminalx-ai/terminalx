import { memo, useCallback, useEffect, useMemo, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUp, Calendar, ChevronRight, MessageSquarePlus, Moon, Play, Plus } from "@/icons";
import { FoldBody } from "@/components/ui/Fold";
import { Notice, StateWord } from "@/components/ui/page";
import {
  AddBotAppsModal,
  AppGlyphTile,
  BOT_APPS_CATALOG,
  readBotConnectedApps,
  writeBotConnectedApps,
  type BotConnectedAppsState,
} from "@/components/settings/AddBotAppsModal";
import type { BotSettingsPart } from "@/components/settings/BotDetailSettings";
import { BotAppLogo } from "@/components/settings/BotAppLogo";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { namedOrganizations } from "@/lib/organizationName";
import { errorMessage, gh, issues, type GitHubConnectionStatus, type LinearStatus } from "@/lib/api";
import { loadAutomationRuns, refreshAutomations, useAutomationStore } from "@/lib/automations";
import { refreshChatApps, useChatApps, useChatAppsError } from "@/lib/botChatApps";
import { cancelBotCheckin, formatCheckinIn, formatRemainingCount, useBotCheckins } from "@/lib/botCheckins";
import { allBotSessions, botChats, botPlaces, chatPlace, type BotPlace } from "@/lib/botChats";
import { clockOf, dutiesApi, dutiesOf, lastRun, reportsToLabel, runAt, runOutcome, wakesOn } from "@/lib/botDuties";
import { sessionsOfBot, stopText, usageLimitOf, useBotStops } from "@/lib/botStops";
import { useTeamBrief } from "@/lib/botHandoffs";
import { giveBotWork, needsYouTrouble, reloadBotItems, sameDay, snoozed, useBotItems, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { hasRoleDraft, useBotRoleMemory } from "@/lib/botMemory";
import { runStateLine, startedStateLine, workerSessions } from "@/lib/botRuns";
import { showBotsDuties, type BotInspectorTab } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { reconnectMachine } from "@/lib/machineConnections";
import { restartRequired } from "@/lib/machines";
import { mcp, type McpServerRow } from "@/lib/mcpServers";
import { useRunsByLead } from "@/lib/orchestration";
import { openTarget, selectCloudWorkspace, useSessionStore } from "@/lib/sessions";
import { openSettingRow } from "@/lib/settingsLinks";
import { relativeTime } from "@/lib/time";
import type { Automation, AutomationRun } from "@/types/automations";
import type { ChatAppService } from "@/types/botChatApps";
import type { DutyState, QuietHours } from "@/types/botDuties";
import type { BotItem } from "@/types/botItems";
import { effectiveAccess, type Bot } from "@/types/bots";
import { dutyRunFailed } from "./botSidebarGroups";
import { ACCESS_NAMES } from "./botLabels";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";
import { cloudWorkspaceKey, machineSectionKey } from "@/types/target";
import { ChatAppDialog, SlackPresenceSwitches } from "./BotChatApps";
import { ChatRow } from "./BotChatRow";
import { StateIcon } from "./BotHome";
import { StartedRunRow } from "./BotRuns";
import { Suggestions } from "./BotSuggestions";
import { UndeliveredNotes } from "./NeedsYou";
import { usePlaceName } from "./useBotPlace";

export type InspectorDrawer = "duties" | "role" | "brief" | "settings";

type CanonicalTab = "home" | "connectors" | "chats" | "files";

function normalizeTab(tab: BotInspectorTab): CanonicalTab {
  if (tab === "connectors" || tab === "chats" || tab === "files" || tab === "home") return tab;
  if (tab === "setup") return "files";
  return "home";
}

export function botAccessLabel(bot: Bot): string {
  const known = effectiveAccess(bot.access);
  // A level a newer app wrote is shown as it is, and acted on as read and report.
  return known === bot.access ? ACCESS_NAMES[known] : `${bot.access} (read and report here)`;
}

/**
 * "Started by <bot>" (PRO-476, 23.04): the runs led from the bot's sessions, each as one row with where it is, and the
 * other sessions its chats started with their state. A run's workers are under its run, not rows of their own.
 */
export function startedRows(
  startedBy: SessionEntry[],
  chats: SessionEntry[],
  runsByLead: Record<string, Run | null>,
): { runs: { run: Run; lead: SessionEntry }[]; sessions: SessionEntry[] } {
  const leads = [...chats, ...startedBy];
  const runs = leads.flatMap((lead) => {
    const run = runsByLead[lead.id];
    return run ? [{ run, lead }] : [];
  });
  const hidden = new Set<string>();
  for (const { run, lead } of runs) {
    for (const id of workerSessions(run)) hidden.add(id);
    hidden.add(lead.id);
  }
  return { runs, sessions: startedBy.filter((session) => !hidden.has(session.id)) };
}

function isDutyQuarantined(duty: Automation): boolean {
  const raw = duty as Automation & { quarantinedShellApproval?: unknown; is_shell_quarantined?: unknown };
  return raw.quarantinedShellApproval === true || raw.is_shell_quarantined === true;
}

function quietSummary(quiet: QuietHours | null): string {
  return quiet ? `${quiet.from}–${quiet.to}, urgent reports only` : "";
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KNOWN_ITEM_STATES = ["planned", "inProgress", "needsYou", "waiting", "done", "dropped"];

const TABS: { id: CanonicalTab; label: string }[] = [
  { id: "home", label: "Work" },
  { id: "chats", label: "Chats" },
  { id: "connectors", label: "Apps" },
  { id: "files", label: "Settings" },
];

/**
 * A bot's own tab in the right panel of its chats: what it works on and does by itself, its chats, the apps that reach
 * it, and how it is set up. The bot's name, state and menu are in the header, and its questions in the band over the
 * chat, so neither is said again here. The panel's frame, width and tabs are the panel's: this is only a page in it, so
 * its own four pages are a line of words, not a second row of tabs.
 */
export const BotInspectorPanel = memo(function BotInspectorPanel({
  bot,
  bots,
  tab,
  onTabChange,
  openSessionId,
  onOpenSession,
  onNewChat,
  busy,
  onOpenItem,
  onOpenDrawer,
}: {
  bot: Bot;
  bots: Bot[];
  tab: BotInspectorTab;
  onTabChange: (tab: BotInspectorTab) => void;
  openSessionId: string | null;
  onOpenSession: (chat: SessionEntry) => void;
  onNewChat: (org?: string) => void;
  busy: boolean;
  onOpenItem: (number: number) => void;
  onOpenDrawer: (drawer: InspectorDrawer, part?: BotSettingsPart) => void;
}) {
  const activeTab = normalizeTab(tab);

  return (
    <div data-testid="bot-inspector-panel" className="flex h-full min-h-0 flex-col">
      <div role="tablist" aria-label={`${bot.name}, more`} className="flex h-9 shrink-0 items-center gap-2.5 px-4 @min-[260px]:gap-4 @min-[260px]:px-5" onKeyDown={moveBetweenTabs}>
        {TABS.map((entry) => {
          const selected = activeTab === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onTabChange(entry.id)}
              data-testid={`inspector-tab-${entry.id}`}
              className={cn(
                "-mx-1 h-6 shrink-0 rounded-md px-1 text-dense outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                selected ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {entry.label}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-6 scrollbar-thin">
        {activeTab === "home" ? (
          <HomeTab key={bot.id} bot={bot} bots={bots} onOpenItem={onOpenItem} onOpenDrawer={onOpenDrawer} />
        ) : activeTab === "connectors" ? (
          <ConnectorsTab bot={bot} />
        ) : activeTab === "chats" ? (
          <ChatsTab bot={bot} openSessionId={openSessionId} onOpenSession={onOpenSession} onNewChat={onNewChat} busy={busy} />
        ) : (
          <FilesTab bot={bot} onOpenDrawer={onOpenDrawer} />
        )}
      </div>
    </div>
  );
});

/** Something here could not be read: why, and the way to read it again. */
function ReadAgain({ what, error, onRetry, testId }: { what: string; error: string; onRetry: () => Promise<unknown> | void; testId?: string }) {
  const [busy, setBusy] = useState(false);
  const retry = () => {
    setBusy(true);
    void Promise.resolve(onRetry()).finally(() => setBusy(false));
  };
  if (restartRequired(error)) return <MachineHostError error={error} onRestarted={retry} stacked className="px-2" />;
  return (
    <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 px-2 text-body" data-testid={testId}>
      <p className="min-w-0 flex-1 basis-40 break-words text-destructive">Couldn't read {what}: {error}</p>
      <Button size="xs" variant="secondary" busy={busy} onClick={retry}>Try again</Button>
    </div>
  );
}

/** Why the bot cannot work now, though nobody paused it, and the one thing that helps. */
function BotStopNotices({ bot }: { bot: Bot }) {
  const { sessions } = useSessionStore();
  const stops = useBotStops(bot, useMemo(() => usageLimitOf(sessionsOfBot(sessions, bot.id)), [sessions, bot.id]));
  const [busy, setBusy] = useState(false);
  if (stops.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="inspector-stops">
      {stops.map((stop) => {
        const { title, body } = stopText(stop, bot.name);
        const action = stop.kind === "limit"
          ? <Button size="xs" variant="secondary" onClick={() => openTarget({ sessionId: stop.sessionId, tabId: stop.tabId })}>Open its chat</Button>
          : stop.kind === "vm"
            ? stop.state !== "destroyed" && <Button size="xs" variant="secondary" onClick={() => selectCloudWorkspace(cloudWorkspaceKey(stop.orgId, stop.workspaceId))}>Open VM</Button>
            : stop.state === "offline" || stop.state === "reconnecting" || stop.state === "disconnected"
              ? <Button size="xs" variant="secondary" busy={busy} onClick={() => { setBusy(true); void reconnectMachine(stop.machineId).finally(() => setBusy(false)); }}>Try again</Button>
              : stop.state === "accessRemoved" && <Button size="xs" variant="secondary" onClick={() => selectCloudWorkspace(machineSectionKey(stop.machineId))}>Machine settings</Button>;
        return <Notice key={stop.kind} tone={stop.kind === "limit" ? "attention" : "neutral"} title={title} action={action || undefined}><p>{body}</p></Notice>;
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Work: its items, its duties, its suggestions

function HomeTab({
  bot,
  bots,
  onOpenItem,
  onOpenDrawer,
}: {
  bot: Bot;
  bots: Bot[];
  onOpenItem: (number: number) => void;
  onOpenDrawer: (drawer: InspectorDrawer, part?: BotSettingsPart) => void;
}) {
  const automations = useAutomationStore();
  const duties = useMemo(() => dutiesOf(automations.automations ?? [], bot.id), [automations.automations, bot.id]);
  const runsMap: Record<string, AutomationRun[]> = automations.runs ?? {};
  const { list, error: itemsError } = useBotItems(bot.id);
  // The count at the panel's button cannot be trusted then, and this is where it leads.
  const trouble = needsYouTrouble(useNeedsYou(), useNeedsYouError(), bot.id);
  const items = list?.items ?? [];
  const activeItems = items.filter((item) => !snoozed(item) && item.state !== "done" && item.state !== "dropped");
  const doneToday = items.filter((item) => item.state === "done" && sameDay(item.closed));
  const [showDone, setShowDone] = useState(false);

  // Scheduled check-ins
  const checkins = useBotCheckins(bot.id);
  const [checkinNow, setCheckinNow] = useState(() => Date.now());
  const [cancellingCheckinId, setCancellingCheckinId] = useState<string | null>(null);
  const [checkinError, setCheckinError] = useState<string | null>(null);

  useEffect(() => {
    if (checkins.length === 0) return;
    setCheckinNow(Date.now());
    const timer = window.setInterval(() => setCheckinNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [checkins.length]);

  const cancelCheckin = (checkinId: string) => {
    setCancellingCheckinId(checkinId);
    setCheckinError(null);
    void cancelBotCheckin(bot.id, checkinId)
      .catch((cause) => setCheckinError(errorMessage(cause)))
      .finally(() => setCancellingCheckinId(null));
  };

  // Automations / duties state
  const [dutyState, setDutyState] = useState<DutyState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dutyError, setDutyError] = useState<string | null>(null);

  const ids = duties.map((duty) => duty.id).join(",");
  useEffect(() => {
    if (typeof loadAutomationRuns !== "function") return;
    for (const id of ids.split(",").filter(Boolean)) void loadAutomationRuns(id).catch(() => {});
  }, [ids]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => dutiesApi.state(bot.id))
      .then((value) => { if (live) setDutyState(value); }, () => { if (live) setDutyState(null); });
    return () => { live = false; };
  }, [bot.id, ids]);

  const leadName = useCallback((id: string) => bots.find((other) => other.id === id)?.name ?? null, [bots]);
  const actDuty = (key: string, work: () => Promise<unknown>) => {
    setBusyId(key);
    setDutyError(null);
    work().catch((cause) => setDutyError(errorMessage(cause))).finally(() => setBusyId(null));
  };

  return (
    <div role="tabpanel" aria-label="Work" className="flex min-w-0 flex-col gap-6" data-testid="inspector-home">
      <BotStopNotices bot={bot} />
      <UndeliveredNotes bots={[bot]} botId={bot.id} />

      <section aria-label="Work" className="flex min-w-0 flex-col gap-1" data-testid="inspector-backlog">
        {itemsError ? <ReadAgain what="its work" error={itemsError} onRetry={() => reloadBotItems(bot.id)} testId="inspector-items-error" />
          : trouble ? <ReadAgain what="what needs you" error={trouble} onRetry={() => reloadBotItems(bot.id)} testId="inspector-needs-error" /> : null}
        <QuickGiveTask bot={bot} />
        {activeItems.length > 0 ? (
          <ul className="flex flex-col" aria-label="In hand">
            {activeItems.map((item) => <InspectorItemRow key={item.number} item={item} onOpen={onOpenItem} />)}
          </ul>
        ) : list === null && itemsError ? null : (
          <p className="px-2 py-1 text-support text-muted-foreground" data-testid="inspector-no-items">Nothing in hand. What {bot.name} takes on shows here, with what it needs from you.</p>
        )}
        {doneToday.length > 0 && (
          <>
            <button type="button" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone} className="flex w-fit items-center gap-1 rounded-md px-2 py-1 text-support text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">
              <ChevronRight aria-hidden className={cn("size-3.5 text-faint transition-transform duration-150", showDone && "rotate-90")} /> Done today <span className="text-faint tabular-nums">{doneToday.length}</span>
            </button>
            <FoldBody open={showDone}>
              <ul className="flex flex-col">{doneToday.map((item) => <InspectorItemRow key={item.number} item={item} onOpen={onOpenItem} />)}</ul>
            </FoldBody>
          </>
        )}
      </section>

      {checkins.length > 0 && (
        <section aria-label="Check-ins" className="flex min-w-0 flex-col gap-1" data-testid="inspector-checkins">
          <PanelHeading title="Check-ins" />
          {checkinError && <p role="alert" className="px-2 text-body text-destructive">{checkinError}</p>}
          <ul className="flex flex-col">
            {checkins.map((checkin) => (
              <li
                key={checkin.id}
                className="tx-row group/row relative flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5"
                data-testid="inspector-checkin-row"
                data-checkin-id={checkin.id}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-body text-foreground" title={checkin.title}>{checkin.title}</div>
                  <p className="truncate text-support tabular-nums text-muted-foreground">
                    {formatRemainingCount(checkin.remaining)} · {formatCheckinIn(checkin.nextAt, checkinNow)}
                  </p>
                </div>
                <span className="tx-row-actions relative z-10 flex shrink-0 items-center">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    busy={cancellingCheckinId === checkin.id}
                    disabled={cancellingCheckinId === checkin.id}
                    aria-label={`Cancel ${checkin.title}`}
                    onClick={() => cancelCheckin(checkin.id)}
                    data-testid="inspector-checkin-cancel"
                  >
                    Cancel
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Duties" className="flex min-w-0 flex-col gap-1" data-testid="inspector-duties">
        <PanelHeading
          title="Duties"
          actions={
            <>
              <WithTooltip label="Every bot's week">
                <Button size="icon-xs" variant="ghost" aria-label="Calendar" onClick={() => showBotsDuties()} data-testid="inspector-open-calendar"><Calendar /></Button>
              </WithTooltip>
              <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("duties")} data-testid="inspector-manage-duties">Manage</Button>
            </>
          }
        />
        {dutyError && <p role="alert" className="px-2 text-body text-destructive">{dutyError}</p>}

        {duties.length > 0 && (
          <ul className="flex flex-col">
            {duties.map((duty) => {
              const last = lastRun(runsMap[duty.id] ?? []);
              const running = last?.status === "running" || last?.status === "pending";
              const failed = last?.status === "failed" || last?.status === "timedOut";
              const quarantined = isDutyQuarantined(duty);
              const runningNow = busyId === `run:${duty.id}`;
              const when = wakesOn(duty, leadName);
              return (
                <li
                  key={duty.id}
                  className="tx-row tx-row-opens group/row relative flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5"
                  data-testid="inspector-duty-row"
                  data-duty={duty.id}
                >
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={() => onOpenDrawer("duties")} className="tx-row-target block max-w-full truncate text-start text-body text-foreground outline-none" title={`${duty.name}. ${when}. Reports to ${reportsToLabel(duty.bot?.reportsTo, bot, bots)}.`}>{duty.name}</button>
                    {running ? <span className="flex" data-testid="inspector-duty-running"><StateWord tone="working" live>Running</StateWord></span>
                      : quarantined ? <span className="flex" title="It came with a shell command from elsewhere, and does not run until you have read and saved it" data-testid="inspector-duty-quarantined"><StateWord tone="attention">Check its command first</StateWord></span>
                      // A failure is read whole, over two lines where the panel is narrow: cut short, only its colour would say it.
                      : <p className={cn("text-body", failed ? "line-clamp-2 break-words text-destructive" : "truncate text-muted-foreground")}>{when}{last ? ` · ${runOutcome(last, leadName)} ${clockOf(runAt(last))}` : ""}</p>}
                  </div>
                  {/* Clear of the switch, which stays at the row's end. */}
                  <span className="tx-row-actions relative z-10 flex shrink-0 items-center [--row-actions-end:2.25rem]">
                    <WithTooltip label={bot.paused ? `${bot.name} is paused` : quarantined ? "Read and save it before it runs" : "Run now"}>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        busy={runningNow}
                        disabled={!!bot.paused || quarantined || running}
                        aria-label={`Run ${duty.name} now`}
                        onClick={() => actDuty(`run:${duty.id}`, () => dutiesApi.run(bot.id, duty.id))}
                        data-testid="inspector-duty-run"
                      >
                        <Play />
                      </Button>
                    </WithTooltip>
                  </span>
                  <Switch
                    size="sm"
                    className="relative z-10"
                    checked={duty.enabled}
                    disabled={busyId === `switch:${duty.id}`}
                    aria-label={duty.name}
                    onCheckedChange={(on) => actDuty(`switch:${duty.id}`, () => dutiesApi.switch(bot.id, duty.id, on))}
                    data-testid="inspector-duty-switch"
                  />
                </li>
              );
            })}
          </ul>
        )}

        {automations.error && <ReadAgain what="the duties" error={automations.error} onRetry={() => refreshAutomations().catch(() => {})} testId="inspector-duties-unreadable" />}
        {duties.length === 0 && !automations.error && <p className="px-2 text-support text-muted-foreground">None yet. Ask {bot.name} in chat to do something on a schedule, or when something happens.</p>}

        {dutyState?.quietHours && (
          <p className="flex items-center gap-1.5 px-2 pt-1 text-support text-muted-foreground" data-testid="inspector-quiet-hours">
            <Moon className="size-3.5 shrink-0 text-faint" />
            <span className="min-w-0 truncate" title={quietSummary(dutyState.quietHours)}>Quiet {quietSummary(dutyState.quietHours)}</span>
          </p>
        )}
      </section>

      <div data-testid="inspector-suggestions">
        <Suggestions bot={bot} compact />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Connectors Tab

function ConnectorsTab({ bot }: { bot: Bot }) {
  const chatApps = useChatApps(bot.id);
  const chatAppsError = useChatAppsError(bot.id);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [linearConnected, setLinearConnected] = useState<boolean | null>(null);
  const [chatAppModal, setChatAppModal] = useState<ChatAppService | null>(null);
  const [appsModalOpen, setAppsModalOpen] = useState(false);
  const [appsModalAppId, setAppsModalAppId] = useState<string | null>(null);
  const [appsModalCustomId, setAppsModalCustomId] = useState<string | null>(null);
  const [connectedApps, setConnectedApps] = useState<BotConnectedAppsState>(() => readBotConnectedApps(bot.id));
  const [liveMcpServers, setLiveMcpServers] = useState<McpServerRow[]>([]);

  const openAppsModal = (opts?: { appId?: string | null; customId?: string | null }) => {
    setAppsModalAppId(opts?.appId ?? null);
    setAppsModalCustomId(opts?.customId ?? null);
    setAppsModalOpen(true);
  };
  const closeAppsModal = () => {
    setAppsModalOpen(false);
    setAppsModalAppId(null);
    setAppsModalCustomId(null);
  };

  useEffect(() => {
    setConnectedApps(readBotConnectedApps(bot.id));
  }, [bot.id]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => mcp?.list?.())
      .then((listing) => {
        if (!live || !listing?.servers) return;
        setLiveMcpServers(listing.servers.filter((s) => !s.off && (s.auth === "none" || s.hasSecret)));
      }, () => {});
    return () => { live = false; };
  }, [appsModalOpen, bot.id]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => gh?.connectionStatus?.())
      .then((status: GitHubConnectionStatus | undefined) => { if (live && status) setGithubConnected(status.state === "connected"); }, () => {});
    Promise.resolve()
      .then(() => issues?.linearStatus?.())
      .then((status: LinearStatus | undefined) => { if (live && status) setLinearConnected(status.connected); }, () => {});
    return () => { live = false; };
  }, []);

  const slack = chatApps?.services.find((s) => s.service === "slack");
  const telegram = chatApps?.services.find((s) => s.service === "telegram");

  const selectedCatalogApps = useMemo(() => {
    const liveIds = new Set(liveMcpServers.map((s) => s.name.toLowerCase()));
    return BOT_APPS_CATALOG.filter(
      (item) =>
        connectedApps.appIds.includes(item.id) ||
        liveIds.has(item.id.toLowerCase()) ||
        liveIds.has(`composio-${item.id.toLowerCase()}`),
    );
  }, [connectedApps.appIds, liveMcpServers]);

  const handleAppsChange = (next: BotConnectedAppsState) => {
    setConnectedApps(next);
    writeBotConnectedApps(bot.id, next);
  };

  return (
    <div role="tabpanel" aria-label="Apps" className="flex min-w-0 flex-col gap-6" data-testid="inspector-connectors">
      <section aria-label="Channels" className="min-w-0" data-testid="inspector-setup-channels">
        <PanelHeading title={`Reach ${bot.name} from`} />
        {!chatApps && chatAppsError && <div className="pb-2"><ReadAgain what="Slack and Telegram" error={chatAppsError} onRetry={() => refreshChatApps(bot.id)} testId="inspector-chat-apps-error" /></div>}
        <ul className="flex flex-col">
          <ChannelRow
            icon={<BotAppLogo id="slack" size="xs" added={!!slack?.connected} />}
            name="Slack"
            connected={!!slack?.connected}
            actionLabel={slack?.connected ? "Manage" : "Connect"}
            disabled={!chatApps}
            onAction={() => setChatAppModal("slack")}
          />
          {slack?.connected && chatApps && chatAppModal !== "slack" && (
            <li className="min-w-0">
              <SlackPresenceSwitches bot={bot} view={chatApps} compact />
            </li>
          )}
          <ChannelRow
            icon={<BotAppLogo id="github" size="xs" added={githubConnected === true} />}
            name="GitHub"
            connected={githubConnected === true}
            actionLabel={githubConnected ? "Manage" : "Connect"}
            onAction={() => openSettingRow("integrations.github")}
          />
          <ChannelRow
            icon={<BotAppLogo id="linear" size="xs" added={linearConnected === true} />}
            name="Linear"
            connected={linearConnected === true}
            actionLabel={linearConnected ? "Manage" : "Connect"}
            onAction={() => openSettingRow("integrations.linear")}
          />
          <ChannelRow
            icon={<BotAppLogo id="telegram" size="xs" added={!!telegram?.connected} />}
            name="Telegram"
            connected={!!telegram?.connected}
            actionLabel={telegram?.connected ? "Manage" : "Connect"}
            disabled={!chatApps}
            onAction={() => setChatAppModal("telegram")}
          />
        </ul>
        {chatAppModal && <ChatAppDialog bot={bot} service={chatAppModal} onClose={() => setChatAppModal(null)} />}
      </section>

      <section aria-label="Apps it can use" className="min-w-0" data-testid="inspector-connected-apps">
        <PanelHeading title="Apps it can use" actions={<Button variant="ghost" size="xs" onClick={() => openAppsModal()} data-testid="inspector-add-connector"><Plus /> Add</Button>} />
        {selectedCatalogApps.length + connectedApps.custom.length === 0 ? (
          <p className="px-2 text-support text-muted-foreground">None yet. Add Google, Notion or another app for {bot.name} to work with.</p>
        ) : (
          <ul className="flex flex-col">
            {selectedCatalogApps.map((item) => (
              <PanelRow key={item.id} lead={<AppGlyphTile item={item} size="sm" added />} title={item.name} onOpen={() => openAppsModal({ appId: item.id })} openLabel={`Manage ${item.name}`} />
            ))}
            {connectedApps.custom.map((item) => (
              <PanelRow key={item.id} lead={<BotAppLogo id="custom" name={item.name} size="sm" added />} title={item.name} onOpen={() => openAppsModal({ customId: item.id })} openLabel={`Manage ${item.name}`} />
            ))}
          </ul>
        )}
      </section>

      <AddBotAppsModal
        open={appsModalOpen}
        botName={bot.name}
        state={connectedApps}
        onChange={handleAppsChange}
        onClose={closeAppsModal}
        initialAppId={appsModalAppId}
        initialCustomId={appsModalCustomId}
      />
    </div>
  );
}

// ---------------------------------------------------------------- Chats Tab

function ChatsTab({
  bot,
  openSessionId,
  onOpenSession,
  onNewChat,
  busy,
}: {
  bot: Bot;
  openSessionId: string | null;
  onOpenSession: (chat: SessionEntry) => void;
  onNewChat: (org?: string) => void;
  busy: boolean;
}) {
  const { sessions } = useSessionStore();
  const { chats, startedBy, dutyRuns } = useMemo(() => botChats(sessions, bot.id), [sessions, bot.id]);
  const runsByLead = useRunsByLead(true);
  const started = useMemo(() => startedRows(startedBy, chats, runsByLead), [startedBy, chats, runsByLead]);

  const ordered = useMemo(() => allBotSessions(sessions, bot.id), [sessions, bot.id]);
  const orderIndex = useMemo(() => new Map(ordered.map((session, idx) => [session.id, idx])), [ordered]);
  const sortedChats = useMemo(
    () => [...chats].sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999)),
    [chats, orderIndex],
  );
  const sortedDutyRuns = useMemo(
    () => [...dutyRuns].sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999)).slice(0, 12),
    [dutyRuns, orderIndex],
  );

  // Which run failed is in the run's own record; the duty's last outcome names no session.
  const { runs: dutyRecords = {} } = useAutomationStore();
  const dutyIds = [...new Set(sortedDutyRuns.map((chat) => chat.botDuty?.id))].join(",");
  useEffect(() => {
    for (const id of dutyIds.split(",").filter(Boolean)) void loadAutomationRuns(id).catch(() => {});
  }, [dutyIds]);

  const { status } = useAccount();
  const places = botPlaces(bot, namedOrganizations(status));
  const placeOf = (chat: SessionEntry) => {
    if (places.length < 2) return undefined;
    const key = chatPlace(chat, bot);
    return key === null ? "No longer works here" : places.find((place) => place.key === key)?.name;
  };

  return (
    <div role="tabpanel" aria-label="Chats" className="flex min-w-0 flex-col gap-5" data-testid="inspector-sessions">
      <SessionGroup
        label={`Chats with ${bot.name}`}
        action={
          places.length > 1 ? (
            <NewChatMenu bot={bot} places={places} busy={busy} onNewChat={onNewChat} />
          ) : (
            <WithTooltip label="New chat">
              <Button variant="ghost" size="icon-xs" aria-label={`New chat in ${bot.name} list`} disabled={busy} onClick={() => onNewChat()}>
                <MessageSquarePlus />
              </Button>
            </WithTooltip>
          )
        }
      >
        {sortedChats.map((chat) => (
          <ChatRow key={chat.id} chat={chat} selected={chat.id === openSessionId} onOpen={onOpenSession} home={!!chat.bot?.home} place={placeOf(chat)} />
        ))}
      </SessionGroup>

      {(started.runs.length > 0 || started.sessions.length > 0) && (
        <SessionGroup label={`Started by ${bot.name}`}>
          {started.runs.map(({ run, lead }) => (
            <StartedRunRow
              key={run.id}
              goal={run.goal}
              state={runStateLine(run)}
              selected={lead.id === openSessionId && !chats.includes(lead)}
              onOpen={() => onOpenSession(lead)}
            />
          ))}
          {started.sessions.map((chat) => (
            <ChatRow
              key={chat.id}
              chat={chat}
              selected={chat.id === openSessionId}
              onOpen={onOpenSession}
              home={false}
              sub={startedStateLine(chat)}
              place={placeOf(chat)}
            />
          ))}
        </SessionGroup>
      )}

      {sortedDutyRuns.length > 0 && (
        <SessionGroup label="Duty runs">
          {sortedDutyRuns.map((chat) => (
            <ChatRow key={chat.id} chat={chat} selected={chat.id === openSessionId} onOpen={onOpenSession} home={false} runFailed={dutyRunFailed(chat, dutyRecords)} />
          ))}
        </SessionGroup>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Settings: what it knows, how it works

function FilesTab({ bot, onOpenDrawer }: { bot: Bot; onOpenDrawer: (drawer: InspectorDrawer, part?: BotSettingsPart) => void }) {
  const { view: memoryView } = useBotRoleMemory(bot);
  const { brief } = useTeamBrief();
  const placeName = usePlaceName(bot.runsOn);

  const memory = memoryView?.memory;
  const secrets = memoryView?.secrets ?? [];
  const pct = memory && memory.budget > 0 ? Math.min(100, Math.round((memory.read / memory.budget) * 100)) : 0;
  const askers = bot.whoCanAsk ?? [];
  const fullAccess = effectiveAccess(bot.access) === "full";
  const unknownAccess = effectiveAccess(bot.access) !== bot.access;
  const briefLine = !brief ? "House rules for every bot" : brief.text.trim() === "" ? "Nothing written yet" : `${brief.lines} ${brief.lines === 1 ? "line" : "lines"}`;

  return (
    <div role="tabpanel" aria-label="Settings" className="flex min-w-0 flex-col gap-5" data-testid="inspector-setup">
      <section aria-label="What it knows">
        <PanelHeading title="What it knows" />
        <ul className="flex flex-col">
          <PanelRow
            testId="inspector-setup-role"
            title="Role"
            note={hasRoleDraft(bot.id) ? <span className="text-warning">Changes not saved</span> : bot.roleTitle}
            onOpen={() => onOpenDrawer("role")}
            openLabel="Open its role"
          />
          <PanelRow
            testId="inspector-setup-memory"
            title="Memory"
            note={
              secrets.length > 0 ? <span className="text-destructive" data-testid="inspector-secret-hygiene">{secrets.length} possible {secrets.length === 1 ? "secret" : "secrets"} in it</span>
                : memory?.off ? "Turned off"
                : memory ? <span className={pct >= 85 ? "text-warning" : undefined}>{memory.read} / {memory.budget} lines{pct >= 85 ? ", nearly full" : ""}</span>
                : "What it has learned"
            }
            onOpen={() => onOpenDrawer("role")}
            openLabel="Open its memory"
          />
          <PanelRow
            testId="inspector-setup-brief"
            title="Team brief"
            note={brief?.outside ? <span className="text-warning">{briefLine}, changed outside TerminalX</span> : briefLine}
            onOpen={() => onOpenDrawer("brief")}
            openLabel="Open the team brief"
          />
        </ul>
      </section>

      <section aria-label="How it works">
        <PanelHeading title="How it works" />
        <ul className="flex flex-col">
          <PanelRow testId="inspector-setup-runs-on" title="Runs on" note={placeName} onOpen={() => onOpenDrawer("settings", "computer")} openLabel="Change where it runs" />
          <PanelRow testId="inspector-setup-access" title="Permissions" note={<span className={fullAccess || unknownAccess ? "text-warning" : undefined}>{botAccessLabel(bot)}</span>} onOpen={() => onOpenDrawer("settings", "permissions")} openLabel="Change what it may do" />
          <PanelRow testId="inspector-setup-who-can-ask" title="Who can ask" note={askers.length === 0 ? "Only you" : `You and ${askers.length} ${askers.length === 1 ? "other" : "others"}`} onOpen={() => onOpenDrawer("settings", "whoCanAsk")} openLabel="Change who can ask" />
          <PanelRow testId="inspector-open-settings" title="All settings" note="Agent, project, tools, skills and the rest" onOpen={() => onOpenDrawer("settings")} />
        </ul>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- Shared Pieces

function QuickGiveTask({ bot }: { bot: Bot }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    giveBotWork(bot.id, clean, "")
      .then(() => setTitle(""), (cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-1" data-testid="inspector-give-task">
      <div className="tx-field mb-1 flex h-8 min-w-0 items-center gap-1.5 rounded-lg ps-3 pe-1">
        <input
          spellCheck={false}
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={`Give ${bot.name} a task…`}
          aria-label={`Give ${bot.name} a task`}
          className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-faint"
        />
        {title.trim() !== "" && <Button type="submit" size="icon-xs" busy={busy} aria-label="Give task"><ArrowUp /></Button>}
      </div>
      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </form>
  );
}

function InspectorItemRow({ item, onOpen }: { item: BotItem; onOpen: (number: number) => void }) {
  const lines = item.doneMeans ?? [];
  const met = lines.filter((line) => line.met).length;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(item.number)}
        data-testid="inspector-item-row"
        data-state={item.state}
        className="flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-ring/45"
      >
        <StateIcon item={item} className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-foreground" title={item.title}>{item.title}</span>
          {/* One line of words, cut at its end where the panel is narrow. */}
          <span className="block truncate text-support text-muted-foreground">
            #{item.number}
            {item.state === "needsYou" && <> · <span className="text-warning">needs you</span></>}
            {lines.length > 0 && ` · ${met} of ${lines.length} done`}
            {!KNOWN_ITEM_STATES.includes(item.state) && ` · ${item.state}`}
            {` · ${relativeTime(item.modified)}`}
          </span>
        </span>
        {item.spentUsd > 0 && <span className="shrink-0 pt-0.5 text-support tabular-nums text-faint" data-testid="inspector-item-spend">{usd.format(item.spentUsd)}</span>}
      </button>
    </li>
  );
}

function SessionGroup({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0">
      <PanelHeading title={label} actions={action} />
      <ul className="flex flex-col gap-0.5">{children}</ul>
    </section>
  );
}

function NewChatMenu({ bot, places, busy, onNewChat }: { bot: Bot; places: BotPlace[]; busy: boolean; onNewChat: (org?: string) => void }) {
  return (
    <DropdownMenu>
      <WithTooltip label="New chat">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`New chat in ${bot.name} list`} disabled={busy}>
            <MessageSquarePlus />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>New chat, working in</DropdownMenuLabel>
        {places.map((place) => (
          <DropdownMenuItem key={place.key} onSelect={() => onNewChat(place.key)}>
            <span className="truncate" title={place.name}>{place.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PanelHeading({ title, actions }: { title: string; actions?: ReactNode }) {
  return (
    <div className="flex h-7 min-w-0 items-center justify-between gap-2 ps-2">
      <h2 className="truncate text-body font-medium text-muted-foreground">{title}</h2>
      {actions && <div className="flex shrink-0 items-center gap-0.5">{actions}</div>}
    </div>
  );
}

/** One thing about the bot: pressed anywhere it opens where that thing is read and changed. */
function PanelRow({ title, note, lead, onOpen, openLabel, testId }: { title: string; note?: ReactNode; lead?: ReactNode; onOpen: () => void; openLabel?: string; testId?: string }) {
  return (
    <li>
      <button type="button" onClick={onOpen} title={openLabel} className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-ring/45" data-testid={testId}>
        {lead}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-foreground">{title}</span>
          {note && <span className="block truncate text-support text-muted-foreground">{note}</span>}
        </span>
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
      </button>
    </li>
  );
}

/** The arrow keys move between the tabs, and the one reached shows. */
function moveBetweenTabs(event: KeyboardEvent<HTMLElement>) {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  const next = tabs[(at + step + tabs.length) % tabs.length];
  next.focus();
  next.click();
}

function ChannelRow({
  icon,
  name,
  connected,
  actionLabel,
  disabled = false,
  onAction,
}: {
  icon: ReactNode;
  name: string;
  connected: boolean;
  actionLabel: string;
  disabled?: boolean;
  onAction: () => void;
}) {
  return (
    <li className="flex h-9 min-w-0 items-center gap-2.5 ps-2 @max-[260px]:gap-1">
      {icon}
      <span className="min-w-0 flex-1 truncate text-body text-foreground">{name}</span>
      {/* The narrowest panel has room for the name or for this: the tick on the icon and Manage say it too. */}
      {connected && <StateWord tone="done" className="shrink-0 @max-[260px]:hidden">On</StateWord>}
      <Button size="xs" variant={connected ? "ghost" : "secondary"} disabled={disabled} onClick={onAction} aria-label={`${actionLabel} ${name}`} className="@max-[260px]:px-1.5">{actionLabel}</Button>
    </li>
  );
}
