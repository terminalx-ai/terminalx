import { useEffect, useMemo, useState } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { ChevronLeft, Play, RotateCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Blank, Notice, Page, Row, Rows, Section, StateWord, Toolbar } from "@/components/ui/page";
import { useMinute } from "@/lib/statusTime";
import { useAccount } from "@/lib/account";
import { namedOrganizations } from "@/lib/organizationName";
import { errorMessage } from "@/lib/api";
import { useAutomationStore } from "@/lib/automations";
import { botDoing, botLastActive, splitBotSessions, useFleetSpend } from "@/lib/botChats";
import { sessionsOfBot, stopWord, usageLimitOf, useBotStops } from "@/lib/botStops";
import { dutiesOf } from "@/lib/botDuties";
import { needsYouCount, needsYouTrouble, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { botMemoryApi, hasRoleDraft, keepRoleDraft } from "@/lib/botMemory";
import { heldLine, usePauseHeld, usePauseHeldError, wasLine } from "@/lib/botPause";
import { loadBotTemplates, pauseAllBots, reloadBots, resumeAllBots, resumeBot, useBotStore } from "@/lib/bots";
import { closeNewBotModal, hasGlobalNewBotModalHost, openNewBotModal, showBotsTeam, useBotsPage, useNewBotModal } from "@/lib/botsPage";
import { openBot, selectSession, useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { Automation } from "@/types/automations";
import type { Bot, BotRoleTemplate } from "@/types/bots";
import type { SessionEntry } from "@/types/session";

const EMPTY_SESSIONS: readonly SessionEntry[] = [];
import { BotAvatar } from "./BotAvatar";
import { accessLabel, reportsToLabel, statusLine, worksInLabel } from "./botLabels";
import { TeamBriefEditor } from "./BotHandoffs";
import { BotMenu } from "./BotMenu";
import { BotRoleMemory } from "./BotRoleMemory";
import { BotsDuties } from "./BotsDuties";
import { BotsFixes } from "./BotsFixes";
import { BotsFrame, type BotsTab } from "./BotsFrame";
import { BotsHandoffs } from "./BotsHandoffs";
import { HeldList, PausedNotice, WhatPauseDoes, dollars } from "./BotsPaused";
import { BotSettingsPage } from "./BotSettingsPage";
import { unreadableText } from "./BotsSidebarSection";
import { FirstBot } from "./FirstBot";
import { NeedsYouQueue } from "./NeedsYouQueue";
import { NewBotModal } from "./NewBotModal";
import { usePlaceName } from "./useBotPlace";

/** From this many bots on, the list can be searched and narrowed; under it, everything is on one screen anyway. */
const SEARCH_FROM = 8;

/**
 * The Bots page: who is on the team, and what they are waiting for. One page looked at four ways (the team, its
 * duties, the hand-offs between bots, the brief they all read); before the first bot, how to get one.
 */
export function BotsView() {
  const page = useBotsPage();
  const store = useBotStore();
  const modal = useNewBotModal();
  // Opening the Bots page looks for edits made to the bots' role and memory outside the app (PRO-470).
  useEffect(() => {
    Promise.resolve().then(() => botMemoryApi.look()).catch(() => {
      /* each bot's own page looks again, and says what went wrong */
    });
  }, []);
  const content =
    page.page === "settings" ? <BotSettingsPage botId={page.botId} />
      : page.page === "roleMemory" ? <BotRoleMemoryPage botId={page.botId} />
      : page.page === "team" && store.loaded && !store.error && store.bots.length === 0 && store.unreadable === 0 ? <FirstBot />
      : <Fleet tab={page.page} focus={page.page === "team" && !!page.focus} />;
  return (
    <>
      {content}
      {!hasGlobalNewBotModalHost() && <NewBotModal open={modal.open} initialRoleId={modal.roleId} onClose={closeNewBotModal} />}
    </>
  );
}

function Fleet({ tab, focus }: { tab: BotsTab; focus: boolean }) {
  const store = useBotStore();
  const sessions = useSessionStore().sessions;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bots = store.bots;
  const allPaused = bots.length > 0 && bots.every((bot) => bot.paused);
  // Until the list is read, or when it could not be and nothing was read before, there is no team to count.
  const known = store.loaded && !(store.error && bots.length === 0);
  const spend = useFleetSpend(bots, sessions);
  // One WeakMap-cached O(S) pass splits sessions by acting bot instead of O(B × S) rescans across Fleet and every BotRow.
  const actingByBot = useMemo(() => splitBotSessions(sessions, bots).acting, [sessions, bots]);
  const working = useMemo(
    () => bots.filter((bot) => !bot.paused && botDoing(actingByBot.get(bot.id) ?? EMPTY_SESSIONS, bot.id)?.state === "working").length,
    [bots, actingByBot],
  );
  const paused = bots.filter((bot) => bot.paused).length;
  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    action().then(() => setError(null), (cause) => setError(errorMessage(cause))).finally(() => setBusy(false));
  };
  const team = bots.length + store.unreadable;
  const lead = !known ? undefined : (
    <span data-testid="bots-status">
      {[
        team === 1 ? "1 bot" : `${team} bots`,
        allPaused ? "all paused" : working > 0 ? `${working} working` : "",
        !allPaused && paused > 0 ? `${paused} paused` : "",
        spend.total && !allPaused ? `${dollars(spend.total)} spent today` : "",
      ].filter(Boolean).join(" · ")}
    </span>
  );
  return (
    <BotsFrame tab={tab} lead={lead} focus={focus} fleet={known && bots.length > 0 ? { allPaused, busy, onPauseAll: () => run(pauseAllBots), onResumeAll: () => run(resumeAllBots) } : null}>
      {error && tab !== "team" && <div className="px-4 pb-3 @min-[640px]/page:px-8"><MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} /></div>}
      {tab === "duties" ? <BotsDuties onOpenSession={selectSession} />
        : tab === "handoffs" ? <BotsHandoffs />
        : tab === "fixes" ? <BotsFixes />
        : tab === "brief" ? <ErrorBoundary label="the team brief"><TeamBriefEditor hideHeading /></ErrorBoundary>
        : <Team known={known} allPaused={allPaused} actingByBot={actingByBot} spend={spend.byBot} error={error} onError={setError} />}
    </BotsFrame>
  );
}

function Team({ known, allPaused, actingByBot, spend, error, onError }: { known: boolean; allPaused: boolean; actingByBot: ReadonlyMap<string, SessionEntry[]>; spend: Record<string, number | null>; error: string | null; onError: (error: string | null) => void }) {
  const store = useBotStore();
  const automations = useAutomationStore().automations;
  const { status: accountStatus } = useAccount();
  const orgs = useMemo(() => namedOrganizations(accountStatus), [accountStatus]);
  const [show, setShow] = useState<"all" | "active" | "paused">("all");
  const [query, setQuery] = useState("");
  const needs = useNeedsYou();
  const needsError = useNeedsYouError();
  const bots = store.bots;
  const somePaused = bots.some((bot) => bot.paused);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return bots.filter((bot) => (show === "all" || (show === "paused") === !!bot.paused) && (!words || `${bot.name} ${bot.roleTitle} ${bot.slug}`.toLowerCase().includes(words)));
  }, [bots, show, query]);

  return (
    <Page width="wide" className="gap-8 pt-2 @min-[640px]/page:pt-3" data-testid="bots-team">
      {!store.loaded && (
        <p role="status" className="flex items-center gap-2 text-support text-muted-foreground" data-testid="bots-reading">
          <ProcessingMark tone="current" decorative className="size-3.5" /> Reading the bots…
        </p>
      )}
      {store.error && (
        <Notice tone="failed" title="Couldn't read the bots" action={<Button variant="outline" size="sm" onClick={() => void reloadBots()} data-testid="bots-retry"><RotateCw /> Try again</Button>}>{store.error}</Notice>
      )}
      {error && <MachineHostError error={error} onRestarted={() => onError(null)} onFailed={onError} />}
      {store.unreadable > 0 && <div data-testid="bots-unreadable"><Notice tone="attention">{unreadableText(store.unreadable)}</Notice></div>}
      {known && allPaused && <PausedNotice bots={bots} />}
      {known && <NeedsYouQueue bots={bots} needs={needs} error={needsError} />}

      {known && bots.length > 0 && (
        <div className="flex min-w-0 flex-col gap-3">
          {bots.length >= SEARCH_FROM && (
            <Toolbar search={query} onSearch={setQuery} placeholder="Find a bot">
              {somePaused && !allPaused && (
                <Segmented aria-label="Show bots" value={show} onChange={setShow} options={[{ value: "all", label: "All" }, { value: "active", label: "Active" }, { value: "paused", label: "Paused" }]} />
              )}
            </Toolbar>
          )}
          {shown.length === 0 ? (
            <Blank title="No bot matches" action={<Button variant="secondary" onClick={() => { setShow("all"); setQuery(""); }}>Show every bot</Button>} />
          ) : (
            <Rows label="Team" data-testid="bots-list">
              {shown.map((bot) => (
                <BotRow
                  key={bot.id}
                  bot={bot}
                  bots={bots}
                  botSessions={actingByBot.get(bot.id) ?? EMPTY_SESSIONS}
                  automations={automations}
                  orgs={orgs}
                  unreadable={store.unreadable}
                  spendToday={spend[bot.id] ?? null}
                  asking={needsYouCount(needs, bot.id)}
                  trouble={needsYouTrouble(needs, needsError, bot.id)}
                  onError={onError}
                />
              ))}
            </Rows>
          )}
        </div>
      )}

      {known && somePaused && <Held bots={bots} />}
      {known && !allPaused && <RolesToAdd bots={bots} />}
      {known && somePaused && <WhatPauseDoes />}
    </Page>
  );
}

/** Roles nobody on the team has yet: worth a look now and then, so folded under the team. */
function RolesToAdd({ bots }: { bots: Bot[] }) {
  const store = useBotStore();
  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(store.templates);
  useEffect(() => {
    if (store.templates) {
      setTemplates(store.templates);
      return;
    }
    let live = true;
    loadBotTemplates().then((list) => { if (live) setTemplates(list); }, () => {
      /* New bot reads them again, and says what went wrong */
    });
    return () => { live = false; };
  }, [store.templates]);
  const hired = new Set(bots.map((bot) => bot.roleTemplateId));
  const free = (templates ?? []).filter((template) => !hired.has(template.id));
  if (free.length === 0) return null;
  return (
    <Section fold title="Roles you could add" count={free.length} data-testid="bots-roles-to-add">
      <Rows label="Roles you could add">
        {free.map((template) => (
          <Row key={template.id} lead={<BotAvatar roleTemplateId={template.id} />} title={template.title} note={template.description} openLabel={`New bot: ${template.title}`} onOpen={() => openNewBotModal(template.id)} />
        ))}
      </Rows>
    </Section>
  );
}

/** What came due, arrived or was answered while bots are paused. */
function Held({ bots }: { bots: Bot[] }) {
  const held = usePauseHeld();
  const error = usePauseHeldError();
  return (
    <Section title="Held while paused">
      <HeldList entries={held?.entries ?? []} bots={bots} held={held} error={error} />
    </Section>
  );
}

/** One bot's Role and memory, reached directly via `showBotRoleMemory` (PRO-470). */
function BotRoleMemoryPage({ botId }: { botId: string }) {
  const store = useBotStore();
  const bot = store.bots.find((value) => value.id === botId) ?? null;
  const [leaving, setLeaving] = useState(false);
  const back = () => (hasRoleDraft(botId) ? setLeaving(true) : showBotsTeam(true));
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="bot-role-memory-page">
      <header className="shrink-0 px-6 pt-5 pb-3" data-testid="bots-header">
        <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col items-start gap-2">
          <Button variant="ghost" size="sm" className="-ms-2.5" onClick={back} data-testid="bot-role-memory-back"><ChevronLeft aria-hidden /> Bots</Button>
          <h1 className="max-w-full truncate text-title text-foreground">{bot ? `${bot.name} · Role and memory` : "Role and memory"}</h1>
        </div>
      </header>
      {leaving && (
        <div role="alertdialog" aria-label="Unsaved changes" className="mx-6 mt-3 flex flex-wrap items-center gap-2 rounded-md bg-warning/10 px-3 py-2 text-body text-warning" data-testid="bot-role-leave">
          <span className="min-w-0 flex-1">The standing instructions have changes that are not saved.</span>
          <Button variant="outline" size="sm" autoFocus onClick={() => setLeaving(false)} data-testid="bot-role-leave-stay">Keep editing</Button>
          <Button variant="ghost" size="sm" onClick={() => { keepRoleDraft(botId, null); showBotsTeam(true); }} data-testid="bot-role-leave-discard">Leave and discard them</Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
        <div className="mx-auto w-full max-w-5xl">
          {bot ? <BotRoleMemory bot={bot} bots={store.bots} unreadable={store.unreadable} /> : (
            <p className="px-6 py-6 text-support text-faint" role={store.loaded ? "alert" : "status"}>
              {!store.loaded ? "Reading the bots…" : store.error ? `Couldn't read the bots: ${store.error}` : "This bot is no longer on the team."}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One bot on the team. Its line says only what sets it apart: a place that is not this computer, an access level that
 * is not the full one, a lead that is not you. A paused bot keeps its Resume in sight; the rest is in the row's menu.
 */
function BotRow({ bot, bots, botSessions, automations, orgs, unreadable, spendToday, asking, trouble, onError }: {
  bot: Bot;
  bots: Bot[];
  botSessions: readonly SessionEntry[];
  automations: readonly Automation[];
  orgs: readonly { id: string; name: string }[];
  unreadable: number;
  spendToday: number | null;
  asking: number;
  trouble: string | null;
  onError: (error: string | null) => void;
}) {
  useMinute();
  const [busy, setBusy] = useState(false);
  const held = usePauseHeld();
  const doing = useMemo(() => (bot.paused ? null : botDoing(botSessions, bot.id)), [bot.paused, botSessions, bot.id]);
  const placeName = usePlaceName(bot.runsOn);
  const duties = useMemo(() => dutiesOf(automations, bot.id), [automations, bot.id]);
  const lastActive = useMemo(() => botLastActive(botSessions, duties, bot.id), [botSessions, duties, bot.id]);
  const holding = bot.paused ? heldLine(bot, held) : "";
  const sameNameAsRole = bot.name.trim().toLowerCase() === bot.roleTitle.trim().toLowerCase();
  const role = [sameNameAsRole ? "" : bot.roleTitle, bot.access === "full" ? "" : accessLabel(bot.access)].filter(Boolean).join(" · ");
  const worksIn = worksInLabel(bot.worksIn, orgs);
  const onlyPersonal = bot.worksIn.length === 1 && bot.worksIn[0] === "personal";
  const facts = [
    role && <span key="role" data-testid="bot-role-line">{role}</span>,
    bot.runsOn !== "thisMac" && <span key="place">on {placeName}</span>,
    duties.length > 0 && <span key="duties">{duties.length === 1 ? "1 duty" : `${duties.length} duties`}</span>,
    !onlyPersonal && <span key="works" data-testid="bot-works-in">{worksIn}</span>,
    bot.reportsTo !== "owner" && <span key="reports" data-testid="bot-reports-to">reports to {reportsToLabel(bot.reportsTo, bots, unreadable)}</span>,
    !!spendToday && <span key="spend" className="tabular-nums" data-testid="bot-spend-today">{dollars(spendToday)} today</span>,
  ].filter((fact): fact is React.JSX.Element => !!fact);
  const resume = () => {
    setBusy(true);
    resumeBot(bot.id).then(() => onError(null), (cause) => onError(errorMessage(cause))).finally(() => setBusy(false));
  };
  return (
    <Row
      data-testid="bot-card"
      data-bot={bot.id}
      data-paused={bot.paused ? "true" : "false"}
      lead={<BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="md" paused={!!bot.paused} />}
      title={<span data-testid="bot-open" title={bot.name}>{bot.name}</span>}
      openLabel={`Open ${bot.name}`}
      onOpen={() => openBot(bot.id)}
      note={
        <span data-testid="bot-meta">
          {bot.paused && holding && holding !== "Nothing held"
            ? <span title={holding} data-testid="bot-paused-held">{holding}</span>
            : facts.map((fact, index) => <span key={fact.key}>{index > 0 && " · "}{fact}</span>)}
        </span>
      }
      state={<Doing bot={bot} doing={doing} asking={asking} trouble={trouble} />}
      // Its room is kept on every row, so the states above and below line up.
      meta={bot.paused ? undefined : <span className="block w-10 text-end" title={lastActive ? `Last active ${new Date(lastActive).toLocaleString()}` : undefined}>{lastActive && !doing ? <span data-testid="bot-last-active">{relativeTime(lastActive)}</span> : null}</span>}
      keepActions={!!bot.paused}
      actions={
        <>
          {bot.paused && <Button variant="secondary" size="sm" busy={busy} onClick={resume} aria-label={`Resume ${bot.name}`} data-testid="bots-paused-resume"><Play /> Resume</Button>}
          <BotMenu bot={bot} places onError={onError} onDeleted={() => {}} />
        </>
      }
    />
  );
}

/** What the bot is doing, in a word or a short line. Its questions are answered above the list, so here they are only a state. */
function Doing({ bot, doing, asking, trouble }: { bot: Bot; doing: ReturnType<typeof botDoing>; asking: number; trouble: string | null }) {
  const { sessions } = useSessionStore();
  const stops = useBotStops(bot, useMemo(() => usageLimitOf(sessionsOfBot(sessions, bot.id)), [sessions, bot.id]));
  const [state, tone, text] = bot.paused
    ? ["paused", "neutral", bot.resumeRequest ? statusLine(bot, null) : wasLine(bot)] as const
    : doing?.state === "working"
      ? ["working", "working", statusLine(bot, doing)] as const
      : doing?.state === "waiting"
        ? ["waiting", "attention", statusLine(bot, doing)] as const
        : asking > 0
          ? ["waiting", "attention", "Waiting for you"] as const
          : stops.length > 0
            ? ["stopped", stops.some((stop) => stop.kind === "limit") ? "attention" : "neutral", stops.map((stop) => stopWord(stop)).join(" · ")] as const
          : ["quiet", "neutral", "Quiet"] as const;
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span className="flex min-w-0 max-w-64" title={text} data-testid="bot-doing-now" data-doing={state} data-tone={tone}>
        <StateWord tone={tone} live={state === "working"}>{text}</StateWord>
      </span>
      {trouble && <span className="flex" title={`Couldn't read: ${trouble}`} data-testid="bot-needs-you"><StateWord tone="failed">Work list can't be read</StateWord></span>}
    </span>
  );
}
