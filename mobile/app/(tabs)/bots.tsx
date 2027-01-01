import { typography } from "@mobile/ui/typography";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { Alert, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { ChevronDown, ChevronRight, Ellipsis, Pause, Play, Plus } from "lucide-react-native";
import { ago, entryQuestion, teamStatus, type Bot, type BotFix, type NeedsYouEntry } from "@mobile/data/bots";
import { BotFixesView } from "@mobile/components/bots/BotFixesView";
import {
  countPendingHandoffs,
  formatSpendUsd,
  useBotsFleetManage,
} from "@mobile/data/use-bots-manage";
import { BotManageSheet } from "@mobile/components/bots/BotManageSheet";
import {
  buildBotSessions,
  groupBotSessionsByStatus,
  listedBotRows,
  useBotsSessionsByBot,
  type BotListedRows,
  type BotSessionRowItem,
} from "@mobile/components/bots/bot-sessions";
import { BotSessionRow } from "@mobile/components/bots/BotSessionRow";
import { buildMoveTargets, resolveBotsManageApi } from "@mobile/components/bots/helpers";
import { useApp } from "@mobile/state/AppProvider";
import { useBotsOverview, useNow } from "@mobile/state/bots";
import { botsOffDetail, useHostWords } from "@mobile/state/host-words";
import { connectionUsable, useConnectionState } from "@mobile/state/connection-view";
import { screenMessage } from "@mobile/transport/connection-errors";
import {
  Asker,
  BotAvatar,
  BotQuestionCard,
  BotSection,
  BotStatusDot,
  NeedsYouHeading,
  botStatusColor,
  teamToneToStatusKind,
  useBotAnswer,
  type BotStatusKind,
} from "@mobile/ui/bots";
import { BotQuestionSheet } from "@mobile/ui/BotQuestionSheet";
import type { LiveStatusGroup } from "@mobile/data/session-list";
import { LiveStatusGroupIcon } from "@mobile/ui/RowStatusMark";
import { GlassIconButton } from "@mobile/ui/glass";
import { MenuSheet, type MenuGroup } from "@mobile/ui/page";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { withTextSizePage } from "@mobile/ui/text-size";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";

const LazyBotDetailView = lazy(() =>
  import("../bot/[botId]").then((m) => ({ default: m.BotDetailView })),
);

type BotsViewMode = "byBot" | "byStatus" | "fixes";

/**
 * The Bots tab (V2.1 / SuperDesign 45.06 + PRO-638):
 * - Header with `By bot | By status` toggle alongside `+ New` / `Pause all` / `Resume all`.
 * - Promoted `Needs you` triage queue at top when pending.
 * - `By bot`: expandable multi-session Bot cards (auto-expanding bots with `Needs you` or running
 *   sessions) showing indented concurrent sessions (Home, Slack, Telegram, GitHub, Linear, Duty)
 *   with live status indicators, app origin badges, and `+` quick-new-session action.
 * - `By status`: live session groups (`Needs attention`, `Running`, `Idle`) with compact bot tags.
 * - Canonical 5 bot status colors (`Needs you` amber, `Working` blue, `Failed` red, `Paused` muted, `Quiet` faint).
 */
function BotsScreen() {
  const app = useApp();
  const router = useRouter();
  const { palette } = useTheme();
  const host = app.activeHost;
  const overview = useBotsOverview(app.api, host?.id, app.connectionEpoch, app.sessions);
  const manageApi = resolveBotsManageApi(app.api);
  const fleet = useBotsFleetManage({
    api: manageApi,
    enabled: Boolean(host && overview.offered === true),
  });
  const connected = connectionUsable(useConnectionState(app));
  const value = overview.value;
  const team = value?.bots.bots ?? [];
  const bots = useMemo(() => new Map(team.map((bot) => [bot.id, bot])), [team]);
  const { chatsByBot, refresh: refreshChats } = useBotsSessionsByBot(
    app.api,
    team,
    Boolean(host && overview.offered === true && team.length > 0),
    app.connectionEpoch,
    app.sessions,
  );
  const answers = useBotAnswer(app.api, () => {
    void overview.refresh();
    void refreshChats();
  });
  const pull = usePullRefresh(async () => {
    await Promise.all([
      overview.refresh(),
      fleet.supported ? fleet.refresh() : Promise.resolve(),
      refreshChats(),
    ]);
  });
  const [viewMode, setViewMode] = useState<BotsViewMode>("byBot");
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState<{ botId: string; number: number } | null>(null);
  const [managingBotId, setManagingBotId] = useState<string | null>(null);
  const [pausing, setPausing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  const now = useNow();
  const words = useHostWords();
  const [selectedBot, setSelectedBot] = useState<{
    botId: string;
    name?: string;
    tab?: string;
    sessionId?: string;
    tabId?: string;
    sessionTitle?: string;
    compose?: string;
  } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);

  if (!host) {
    return (
      <Screen title="Bots" maxWidth={480}>
        <EmptyState
          title="Choose a computer"
          detail="Connect to a paired computer to see its bots."
        />
        <Button label="Open Machines" onPress={() => router.navigate("/(tabs)")} />
      </Screen>
    );
  }
  if (overview.offered === false) {
    return (
      <Screen title="Bots" maxWidth={480}>
        <EmptyState title="Bots are off" detail={botsOffDetail(host.platform)} />
      </Screen>
    );
  }

  const entries = (value?.needsYou.entries ?? []).filter((entry) => bots.has(entry.botId));
  const counts = new Map((value?.needsYou.counts ?? []).map((count) => [count.botId, count]));
  const lines = new Map((value?.team ?? []).map((line) => [line.botId, line]));
  const everyPaused = team.length > 0 && team.every((bot) => bot.paused);
  const pausedCount = team.filter((bot) => Boolean(bot.paused)).length;
  const activeCount = team.length - pausedCount;
  const canAuthor = fleet.supported && fleet.canDrive;
  const handoffCounts = countPendingHandoffs(fleet.handoffs);
  const moveTargets = buildMoveTargets(app.hosts, host.id, words.This);
  const appSessions = app.sessions ?? [];

  const botModels = team.map((bot) => {
    const count = counts.get(bot.id);
    const line = lines.get(bot.id);
    const status = teamStatus(bot, line, count?.needsYou ?? 0, now);
    const sessions = buildBotSessions({
      bot,
      chats: chatsByBot[bot.id] ?? [],
      needsYouEntries: entries,
      needsYouCount: count?.needsYou ?? 0,
      teamLine: line,
      appSessions,
    });
    const hasFailed = Boolean(count?.error) || sessions.some((s) => s.status === "failed");
    const statusKind: BotStatusKind =
      hasFailed && status.tone !== "needs" && !bot.paused
        ? "failed"
        : teamToneToStatusKind(status.tone);
    // What waits is at the top of the page and what it works on is in its line: its sessions show when asked for.
    const expanded = expandedOverrides[bot.id] ?? false;
    return { bot, status, statusKind, listed: listedBotRows(sessions, appSessions), expanded };
  });

  const allSessions = botModels.flatMap((m) => m.listed.rows);
  const statusGroups = groupBotSessionsByStatus(allSessions);

  const openEntry = (entry: NeedsYouEntry) => {
    if (entry.kind === "item") return setOpen({ botId: entry.botId, number: entry.item.number });
    if (layout.isSplit) {
      setSelectedBot({
        botId: entry.botId,
        name: bots.get(entry.botId)?.name,
        sessionId: entry.sessionId,
        tabId: entry.tabId,
        sessionTitle: entry.sessionTitle,
      });
      return;
    }
    // An agent's question in one of the bot's sessions is answered on its card there.
    router.push({
      pathname: "/session/[sessionId]",
      params: {
        sessionId: entry.sessionId,
        tabId: entry.tabId,
        hostId: host.id,
        title: entry.sessionTitle,
      },
    });
  };

  const openBotDetail = (bot: Bot) => {
    if (layout.isSplit) {
      setSelectedBot({ botId: bot.id, name: bot.name });
      return;
    }
    router.push({
      pathname: "/bot/[botId]",
      params: { botId: bot.id, name: bot.name },
    });
  };

  const openBotNewSession = (bot: Bot) => {
    if (layout.isSplit) {
      setSelectedBot({ botId: bot.id, name: bot.name, compose: "1" });
      return;
    }
    router.push({
      pathname: "/bot/[botId]",
      params: { botId: bot.id, name: bot.name, compose: "1" },
    });
  };

  const openBotSession = (bot: Bot, session: BotSessionRowItem) => {
    if (layout.isSplit) {
      setSelectedBot({
        botId: bot.id,
        name: bot.name,
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        ...(session.tabId ? { tabId: session.tabId } : {}),
        ...(session.title ? { sessionTitle: session.title } : {}),
      });
      return;
    }
    router.push({
      pathname: "/bot/[botId]",
      params: {
        botId: bot.id,
        name: bot.name,
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        ...(session.tabId ? { tabId: session.tabId } : {}),
        ...(session.title ? { sessionTitle: session.title } : {}),
      },
    });
  };

  const toggleExpand = (botId: string, currentlyExpanded: boolean) => {
    setExpandedOverrides((prev) => ({ ...prev, [botId]: !currentlyExpanded }));
  };

  const pauseAll = () =>
    Alert.alert(
      "Pause every bot?",
      "Their duties stop waking and they start no new work until you resume them. Each still answers you in its chat.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Pause all",
          style: "destructive",
          onPress: () => {
            setPausing(true);
            void app.api
              .pauseAllBots()
              .then(() => overview.refresh())
              .catch((cause: unknown) =>
                Alert.alert(
                  "Could not pause the bots",
                  screenMessage(cause, `Couldn’t reach ${words.the}. Try again once it is connected.`),
                ),
              )
              .finally(() => setPausing(false));
          },
        },
      ],
    );

  const resumeAll = async () => {
    setResuming(true);
    try {
      const res = await fleet.resumeAll();
      if (!res.ok) {
        Alert.alert("Could not resume the bots", res.message);
        return;
      }
      await overview.refresh();
    } finally {
      setResuming(false);
    }
  };

  const openHireBot = () => {
    router.push("/bot/new");
  };

  const [newest, ...others] = entries;
  const sheetEntry = open
    ? entries.find(
        (entry) =>
          entry.kind === "item" && entry.botId === open.botId && entry.item.number === open.number,
      )
    : undefined;
  const sheetBot = open ? bots.get(open.botId) : undefined;
  const managingBot = managingBotId ? bots.get(managingBotId) ?? null : null;

  const spent = fleet.spend && fleet.spend.totalUsd > 0 ? `${formatSpendUsd(fleet.spend.totalUsd)} today` : null;
  // Pausing is for a moment like any other; it is found where a page's other actions are, not beside the title.
  const menuGroups: MenuGroup[] = [
    {
      id: "group",
      title: "Group by",
      items: [
        { id: "by-bot", testID: "bots-group-by-bot", label: "Bot", selected: viewMode === "byBot", onPress: () => setViewMode("byBot") },
        { id: "by-status", testID: "bots-group-by-status", label: "Status", selected: viewMode === "byStatus", onPress: () => setViewMode("byStatus") },
        { id: "fixes", testID: "bots-view-fixes", label: "Fixes", selected: viewMode === "fixes", onPress: () => setViewMode("fixes") },
      ],
    },
    {
      id: "all",
      title: "All bots",
      items: [
        canAuthor && pausedCount > 0 && { id: "resume-all", testID: "resume-all-bots", label: "Resume all bots", disabled: resuming || fleet.mutating || !connected, icon: (color) => <Play size={18} color={color} strokeWidth={1.9} />, onPress: () => void resumeAll() },
        !everyPaused && { id: "pause-all", label: "Pause all bots", detail: "Their duties stop waking. Each still answers you.", disabled: pausing || !connected, icon: (color) => <Pause size={18} color={color} strokeWidth={1.9} />, onPress: pauseAll },
      ],
    },
  ];

  const titleActions =
    team.length > 0 || canAuthor ? (
      <View style={styles.headerActions}>
        {team.length > 0 ? <GlassIconButton testID="bots-menu" label="View and more" size={40} icon={<Ellipsis size={20} color={palette.ink} strokeWidth={1.8} />} onPress={() => setMenuOpen(true)} /> : null}
        {canAuthor && team.length > 0 ? <GlassIconButton testID="hire-bot-button" label="New bot" size={40} prominent disabled={!connected} icon={<Plus size={20} color={palette.accentInk} strokeWidth={2} />} onPress={openHireBot} /> : null}
      </View>
    ) : undefined;

  const activeBot = selectedBot && team.some((b) => b.id === selectedBot.botId)
    ? selectedBot
    : team[0]
      ? { botId: team[0].id, name: team[0].name }
      : null;

  const masterList = (
    <Screen
      title="Bots"
      titleActions={titleActions}
      refreshControl={
        <RefreshControl
          refreshing={pull.refreshing}
          onRefresh={pull.onRefresh}
          tintColor={palette.accent}
        />
      }
    >
      {overview.error && !value ? (
        <EmptyState title="Bots unavailable" detail={overview.error} />
      ) : null}
      {!value && !overview.error ? (
        <EmptyState busy title="Loading bots" detail={`Reading the team from ${words.your}.`} />
      ) : null}

      {value && fleet.supported && team.length > 0 ? (
        <Text testID="fleet-status-strip" style={[styles.fleetSummary, { color: palette.muted }]}>
          {[
            `${activeCount} active`,
            pausedCount > 0 ? `${pausedCount} paused` : null,
            handoffCounts.openHandoffs > 0 ? `${handoffCounts.openHandoffs} ${handoffCounts.openHandoffs === 1 ? "handoff" : "handoffs"} between them` : null,
            spent,
          ].filter(Boolean).join(" · ")}
        </Text>
      ) : null}

      {entries.length ? (
        <>
          <NeedsYouHeading count={entries.length} />
          {newest ? (
            <NewestQuestion
              entry={newest}
              bot={bots.get(newest.botId)!}
              now={now}
              connected={connected}
              answering={answers.answering}
              error={
                newest.kind === "item"
                  ? answers.errors[`${newest.botId}:${newest.item.number}`]
                  : undefined
              }
              onAnswer={(index) =>
                newest.kind === "item" &&
                void answers.answer(bots.get(newest.botId)!, newest.item, { answer: index })
              }
              onOpen={() => openEntry(newest)}
            />
          ) : null}
          {others.length ? (
            <Card>
              {others.map((entry, index) => {
                const bot = bots.get(entry.botId)!;
                return (
                  <Pressable
                    key={
                      entry.kind === "item"
                        ? `${entry.botId}:${entry.item.number}`
                        : `${entry.sessionId}:${entry.requestId}`
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`${bot.name} asks: ${entryQuestion(entry)}`}
                    onPress={() => openEntry(entry)}
                    style={({ pressed }) => [
                      styles.row,
                      index > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                      pressed && { backgroundColor: palette.selected },
                    ]}
                  >
                    <BotAvatar bot={bot} size={28} />
                    <Text numberOfLines={1} style={[styles.rowText, { color: palette.ink }]}>
                      {entryQuestion(entry)}
                    </Text>
                    <ChevronRight size={16} color={palette.muted} />
                  </Pressable>
                );
              })}
            </Card>
          ) : null}
        </>
      ) : null}

      {value ? (
        viewMode === "fixes" ? (
          <BotFixesView
            fixes={value.fixes ?? []}
            appliedCount={value.appliedFixesCount}
            now={now}
            canDrive={canAuthor}
            connected={connected}
            onDismiss={
              typeof app.api?.botsFixDismiss === "function"
                ? async (fix: BotFix) => {
                    const res = await app.api.botsFixDismiss({
                      ...(fix.botId ? { id: fix.botId } : {}),
                      fixId: fix.id,
                    });
                    if (res.ok) void overview.refresh();
                    return res.ok ? { ok: true } : { ok: false, message: res.message };
                  }
                : undefined
            }
          />
        ) : team.length ? (
          viewMode === "byBot" ? (
            <>
              <BotSection>Team</BotSection>
              <View style={styles.botCardStack}>
                {botModels.map(({ bot, status, statusKind, listed, expanded }) => (
                  <ExpandableBotCard
                    key={bot.id}
                    bot={bot}
                    status={status}
                    statusKind={statusKind}
                    listed={listed}
                    expanded={expanded}
                    compact={layout.isSplit}
                    selected={layout.isSplit && activeBot?.botId === bot.id}
                    now={now}
                    canManage={canAuthor}
                    onToggleExpand={() => toggleExpand(bot.id, expanded)}
                    onPressBot={() => openBotDetail(bot)}
                    onNewSession={() => openBotNewSession(bot)}
                    onManage={() => setManagingBotId(bot.id)}
                    onPressSession={(session) => openBotSession(bot, session)}
                    onPressStarted={() => router.navigate("/(tabs)/sessions")}
                  />
                ))}
              </View>
            </>
          ) : (
            <View testID="bots-by-status-view" style={styles.statusGroupStack}>
              <StatusSessionGroup
                testID="status-group-needs-attention"
                title="Needs you"
                liveStatus="needs_attention"
                sessions={statusGroups.needsAttention}
                bots={bots}
                now={now}
                onPressSession={(bot, session) => openBotSession(bot, session)}
              />
              <StatusSessionGroup
                testID="status-group-running"
                title="Running"
                liveStatus="running"
                sessions={statusGroups.running}
                bots={bots}
                now={now}
                onPressSession={(bot, session) => openBotSession(bot, session)}
              />
              <StatusSessionGroup
                testID="status-group-unread"
                title="Unread"
                liveStatus="unread"
                sessions={statusGroups.unread}
                bots={bots}
                now={now}
                onPressSession={(bot, session) => openBotSession(bot, session)}
              />
              <StatusSessionGroup
                testID="status-group-idle"
                title="Idle"
                liveStatus="idle"
                sessions={statusGroups.idle}
                bots={bots}
                now={now}
                onPressSession={(bot, session) => openBotSession(bot, session)}
              />
            </View>
          )
        ) : (
          <>
            {canAuthor ? (
              <View testID="bots-empty-hire" style={styles.emptyWrap}>
                <EmptyState
                  title="No bots yet"
                  detail="A bot has a role and works by itself: it reviews pull requests, watches a repository, triages issues. It asks here when it needs you."
                  action={<Button testID="empty-hire-bot-button" label="New bot" disabled={!connected} onPress={openHireBot} />}
                />
              </View>
            ) : fleet.supported && !fleet.canDrive ? (
              <EmptyState
                title="No bots yet"
                detail="This paired device is view-only. Pair it again with full use to add or change bots."
              />
            ) : (
              <EmptyState
                title="No bots yet"
                detail={`Add one on ${words.your}, from Bots in the sidebar.`}
              />
            )}
          </>
        )
      ) : null}

      {overview.error && value ? (
        <Text style={[styles.error, { color: palette.danger }]}>{overview.error}</Text>
      ) : null}

      {open && sheetBot ? (
        <BotQuestionSheet
          bot={sheetBot}
          item={sheetEntry?.kind === "item" ? sheetEntry.item : null}
          connected={connected}
          busy={answers.answering === `${open.botId}:${open.number}`}
          error={answers.errors[`${open.botId}:${open.number}`]}
          onAnswer={(reply) =>
            sheetEntry?.kind === "item"
              ? answers.answer(sheetBot, sheetEntry.item, reply)
              : Promise.resolve({
                  ok: false,
                  message: `${sheetBot.name} no longer asks this.`,
                })
          }
          onClose={() => setOpen(null)}
        />
      ) : null}

      {managingBot && canAuthor ? (
        <BotManageSheet
          bot={managingBot}
          moveTargets={moveTargets}
          busy={fleet.mutating}
          onNewSession={() => openBotNewSession(managingBot)}
          onEdit={() => {
            if (layout.isSplit) {
              setSelectedBot({ botId: managingBot.id, name: managingBot.name, tab: "Settings" });
              setManagingBotId(null);
              return;
            }
            router.push({
              pathname: "/bot/[botId]",
              params: { botId: managingBot.id, name: managingBot.name, tab: "Settings" },
            });
          }}
          onMove={async (destination) => {
            const res = await fleet.moveBot(managingBot.id, destination);
            if (res.ok) await overview.refresh();
            return res;
          }}
          onDelete={async () => {
            const res = await fleet.deleteBot(managingBot.id);
            if (res.ok) await overview.refresh();
            return res;
          }}
          onClose={() => setManagingBotId(null)}
        />
      ) : null}
    </Screen>
  );

  const menu = <MenuSheet testID="bots-menu-sheet" visible={menuOpen} title="Bots" groups={menuGroups} onClose={() => setMenuOpen(false)} />;
  if (!layout.isSplit) return <>{masterList}{menu}</>;

  return <>
    {menu}
    <AdaptiveSplitLayout
      testID="bots-split-layout"
      options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
      sidebarCollapsed={sidebarCollapsed}
      onToggleSidebar={toggleSidebar}
      master={masterList}
      hasSelection={Boolean(activeBot)}
      detail={
        activeBot ? (
          <Suspense fallback={<SplitDetailPlaceholder title="Loading bot…" detail="Opening bot details." />}>
            <LazyBotDetailView
              key={`${activeBot.botId}:${activeBot.sessionId ?? ""}:${activeBot.tab ?? ""}:${activeBot.compose ?? ""}`}
              botId={activeBot.botId}
              name={activeBot.name}
              tab={activeBot.tab}
              sessionId={activeBot.sessionId}
              tabId={activeBot.tabId}
              sessionTitle={activeBot.sessionTitle}
              compose={activeBot.compose}
              embedded
              onDeleted={() => setSelectedBot(null)}
            />
          </Suspense>
        ) : null
      }
      emptyDetail={
        <SplitDetailPlaceholder
          title="Select a bot"
          detail="Choose a bot from the sidebar to review its work, duties, and live sessions."
        />
      }
    />
  </>;
}

/** The newest question across the bots, answerable from here (23.08: "Approve and start", "Open"). */
function NewestQuestion({
  entry,
  bot,
  now,
  connected,
  answering,
  error,
  onAnswer,
  onOpen,
}: {
  entry: NeedsYouEntry;
  bot: Bot;
  now: number;
  connected: boolean;
  answering: string | null;
  error?: string;
  onAnswer(index: number): void;
  onOpen(): void;
}) {
  const { palette } = useTheme();
  if (entry.kind === "item") {
    return (
      <BotQuestionCard
        compact
        bot={bot}
        item={entry.item}
        asker={<Asker bot={bot} />}
        time={ago(entry.at, now)}
        busy={answering === `${entry.botId}:${entry.item.number}`}
        disabled={!connected || answering !== null}
        error={error}
        onAnswer={onAnswer}
        onOpen={onOpen}
      />
    );
  }
  return (
    <Card style={[styles.agent, { borderColor: `${palette.warning}66` }]}>
      <View style={styles.agentHead}>
        <Asker bot={bot} />
        <Text style={[styles.time, { color: palette.muted }]}>{ago(entry.at, now)}</Text>
      </View>
      <Text style={[styles.agentQuestion, { color: palette.ink }]}>{entryQuestion(entry)}</Text>
      <Text numberOfLines={1} style={[styles.agentSession, { color: palette.muted }]}>
        {`In ${entry.sessionTitle}`}
      </Text>
      <Button label="Open" kind="secondary" onPress={onOpen} />
    </Card>
  );
}

/**
 * Expandable multi-session Bot card (`By bot` mode, SuperDesign 45.06):
 * - Header: chevron toggle, role avatar with canonical 5-state dot, Name + Role, status line,
 *   `+` quick-new-session button, and optional `⋯` manage button.
 * - Expanded body: indented concurrent sessions with live status dots & app origin badges.
 */
function ExpandableBotCard({
  bot,
  status,
  statusKind,
  listed,
  expanded,
  compact = false,
  selected = false,
  now,
  canManage,
  onToggleExpand,
  onPressBot,
  onNewSession,
  onManage,
  onPressSession,
  onPressStarted,
}: {
  bot: Bot;
  status: ReturnType<typeof teamStatus>;
  statusKind: BotStatusKind;
  listed: BotListedRows;
  expanded: boolean;
  compact?: boolean;
  selected?: boolean;
  now: number;
  canManage: boolean;
  onToggleExpand(): void;
  onPressBot(): void;
  onNewSession(): void;
  onManage(): void;
  onPressSession(session: BotSessionRowItem): void;
  onPressStarted(): void;
}) {
  const { palette } = useTheme();
  const statusColor = botStatusColor(statusKind, palette);
  const { rows: sessions, quietRuns, started } = listed;
  const [runsOpen, setRunsOpen] = useState(false);
  const avatarDot: BotStatusKind | null = statusKind === "quiet" ? null : statusKind;

  return (
    <Card
      testID={`bot-card-${bot.id}`}
      style={selected ? { borderColor: palette.accent, backgroundColor: palette.selected } : undefined}
    >
      <View style={[styles.teamOuter, compact && styles.teamOuterCompact]}>
        <Pressable
          testID={`bot-expand-${bot.id}`}
          accessibilityRole="button"
          accessibilityLabel={
            expanded
              ? `Collapse ${bot.name} sessions`
              : `Expand ${bot.name} sessions`
          }
          accessibilityState={{ expanded }}
          onPress={onToggleExpand}
          hitSlop={6}
          style={({ pressed }) => [styles.chevronBtn, compact && styles.chevronBtnCompact, pressed && { opacity: 0.6 }]}
        >
          {expanded ? (
            <ChevronDown size={compact ? 14 : 16} color={palette.muted} strokeWidth={2} />
          ) : (
            <ChevronRight size={compact ? 14 : 16} color={palette.muted} strokeWidth={2} />
          )}
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${bot.name}, ${bot.roleTitle}. ${status.text}`}
          onPress={onPressBot}
          style={({ pressed }) => [styles.team, compact && styles.teamCompact, pressed && { backgroundColor: palette.selected }]}
        >
          <BotAvatar bot={bot} size={compact ? 28 : 38} dot={avatarDot} />
          <View style={styles.teamText}>
            <Text numberOfLines={1} style={[styles.teamName, { color: palette.ink }]}>
              {bot.name}
              {!compact && bot.roleTitle ? (
                <Text style={[styles.teamRole, { color: palette.muted }]}>
                  {`  ${bot.roleTitle}`}
                </Text>
              ) : null}
            </Text>
            <View style={styles.statusLineRow}>
              <BotStatusDot kind={statusKind} size={6} />
              <Text numberOfLines={1} style={[styles.teamStatus, { color: statusColor }]}>
                {status.text}
              </Text>
            </View>
          </View>
          {status.at ? (
            <Text style={[styles.time, { color: palette.muted }]}>{status.at}</Text>
          ) : null}
        </Pressable>

        <View style={[styles.rowActions, compact && styles.rowActionsCompact]}>
          {canManage ? (
            <Pressable
              testID={`manage-bot-${bot.id}`}
              accessibilityRole="button"
              accessibilityLabel={`Manage ${bot.name}`}
              onPress={onManage}
              hitSlop={6}
              style={({ pressed }) => [
                styles.manageBtn,
                compact && styles.manageBtnCompact,
                { backgroundColor: pressed ? palette.selected : "transparent" },
              ]}
            >
              <Ellipsis size={compact ? 16 : 20} color={palette.muted} />
            </Pressable>
          ) : (
            <Pressable
              testID={`bot-new-session-${bot.id}`}
              accessibilityRole="button"
              accessibilityLabel={`New session with ${bot.name}`}
              onPress={onNewSession}
              hitSlop={6}
              style={({ pressed }) => [
                styles.manageBtn,
                compact && styles.manageBtnCompact,
                { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
              ]}
            >
              <Plus size={compact ? 14 : 15} color={palette.ink} strokeWidth={2} />
            </Pressable>
          )}
        </View>
      </View>

      {expanded && sessions.length + quietRuns.length + started > 0 ? (
        <View
          testID={`bot-sessions-${bot.id}`}
          style={[
            styles.sessionsWrap,
            { borderTopColor: palette.border },
          ]}
        >
          {sessions.map((session, idx) => (
            <BotSessionRow
              key={session.key}
              session={session}
              now={now}
              indented
              first={idx === 0}
              onPress={() => onPressSession(session)}
            />
          ))}
          {quietRuns.length > 0 ? (
            <QuietLine testID={`bot-quiet-runs-${bot.id}`} label={`${quietRuns.length} earlier duty ${quietRuns.length === 1 ? "run" : "runs"}`} expanded={runsOpen} onPress={() => setRunsOpen((open) => !open)} />
          ) : null}
          {runsOpen ? quietRuns.map((session) => <BotSessionRow key={session.key} session={session} now={now} indented onPress={() => onPressSession(session)} />) : null}
          {started > 0 ? (
            <QuietLine testID={`bot-started-${bot.id}`} label={`Started ${started} ${started === 1 ? "session" : "sessions"}`} hint="Shows the sessions, by project" onPress={onPressStarted} />
          ) : null}
        </View>
      ) : null}
    </Card>
  );
}

/** A line under a bot's chats that stands for others: it opens them in place, or leads to where they are listed. */
function QuietLine({ testID, label, hint, expanded, onPress }: { testID: string; label: string; hint?: string; expanded?: boolean; onPress(): void }) {
  const { palette } = useTheme();
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      onPress={onPress}
      style={({ pressed }) => [styles.quietLine, { borderTopColor: palette.border }, pressed && { backgroundColor: palette.selected }]}
    >
      <Text numberOfLines={1} style={[styles.quietText, { color: palette.muted }]}>{label}</Text>
      <Chevron size={14} color={palette.muted} strokeWidth={2} />
    </Pressable>
  );
}

/** Live status bucket for `By status` mode (`Needs attention`, `Running`, `Unread`, `Idle`). */
function StatusSessionGroup({
  testID,
  title,
  liveStatus,
  sessions,
  bots,
  now,
  onPressSession,
}: {
  testID: string;
  title: string;
  liveStatus: LiveStatusGroup;
  sessions: readonly BotSessionRowItem[];
  bots: ReadonlyMap<string, Bot>;
  now: number;
  onPressSession(bot: Bot, session: BotSessionRowItem): void;
}) {
  const { palette } = useTheme();
  if (sessions.length === 0) return null;
  const headingColor = palette.ink;

  return (
    <View testID={testID} style={styles.statusGroup}>
      <View style={styles.statusGroupHead}>
        <LiveStatusGroupIcon
          status={liveStatus}
          palette={palette}
          size={14}
          active={liveStatus === "running"}
        />
        <Text
          accessibilityRole="header"
          style={[styles.statusGroupTitle, { color: headingColor }]}
        >
          {title}
        </Text>
      </View>
      <Card>
        {sessions.map((session, index) => {
          const bot = bots.get(session.botId);
          if (!bot) return null;
          return (
            <BotSessionRow
              key={session.key}
              session={session}
              now={now}
              first={index === 0}
              botTag={bot}
              onPress={() => onPressSession(bot, session)}
            />
          );
        })}
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  fleetSummary: { ...typography.support, marginLeft: 4, marginTop: -6, fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, minHeight: 52 },
  rowText: { flex: 1, ...typography.body },
  agent: { padding: 14, gap: 8 },
  agentHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  agentQuestion: { fontSize: 16, fontWeight: "600", lineHeight: 22 },
  agentSession: { ...typography.body },
  botCardStack: { gap: 10 },
  teamOuter: { flexDirection: "row", alignItems: "center", paddingLeft: 6, paddingRight: 10 },
  teamOuterCompact: { paddingLeft: 4, paddingRight: 6 },
  chevronBtn: {
    width: 28,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  chevronBtnCompact: {
    width: 22,
  },
  team: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 6,
    paddingVertical: 12,
  },
  teamCompact: {
    gap: 7,
    paddingHorizontal: 4,
    paddingVertical: 10,
  },
  rowActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowActionsCompact: { gap: 4 },
  manageBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  manageBtnCompact: {
    width: 26,
    height: 26,
    borderRadius: 8,
  },
  teamText: { flex: 1, minWidth: 0, gap: 3 },
  teamName: { ...typography.body, fontWeight: "600" },
  teamRole: { ...typography.body, fontWeight: "400" },
  statusLineRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  teamStatus: { flex: 1, ...typography.body },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  sessionsWrap: { borderTopWidth: StyleSheet.hairlineWidth },
  quietLine: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, paddingLeft: 58, paddingRight: 14, borderTopWidth: StyleSheet.hairlineWidth },
  quietText: { flex: 1, ...typography.body },
  statusGroupStack: { gap: 14 },
  statusGroup: { gap: 8 },
  statusGroupHead: { flexDirection: "row", alignItems: "center", gap: 7, marginLeft: 4 },
  statusGroupTitle: { ...typography.body, fontWeight: "600" },
  emptyWrap: { gap: 12 },
  error: { ...typography.body, textAlign: "center" },
});

// Laid out again when the text size changes while the app is open (PRO-601).
export default withTextSizePage(BotsScreen);
