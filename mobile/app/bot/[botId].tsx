import { typography } from "@mobile/ui/typography";
import { lazy, Suspense, useMemo, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react-native";
import { ago, type BotChat, type BotDuty, type BotFix } from "@mobile/data/bots";
import { selectBotCheckIn } from "@mobile/data/bot-checkins";
import { partitionBotFixes } from "@mobile/data/bot-fixes";
import { BotCheckInLine } from "@mobile/components/bots/BotCheckInLine";
import {
  formatSpendUsd,
  useBotManageDetail,
  useBotsFleetManage,
} from "@mobile/data/use-bots-manage";
import {
  BotInspectorSheet,
  type InspectorTab,
  type SetupSection,
} from "@mobile/components/bots/BotInspectorSheet";
import {
  buildBotSessions,
} from "@mobile/components/bots/bot-sessions";
import { BotSessionRow } from "@mobile/components/bots/BotSessionRow";
import { MONO_FONT } from "@mobile/components/bots/BotToggleSwitch";
import { buildMoveTargets, resolveBotsManageApi } from "@mobile/components/bots/helpers";
import { useApp } from "@mobile/state/AppProvider";
import { useBotHome, useBotsOverview, useNow } from "@mobile/state/bots";
import { botsOffDetail, useHostWords } from "@mobile/state/host-words";
import { connectionUsable, useConnectionState } from "@mobile/state/connection-view";
import { screenMessage } from "@mobile/transport/connection-errors";
import {
  BotAvatar,
  BotQuestionCard,
  BotSection,
  BotStatusDot,
  botStatusLabel,
  NeedsYouHeading,
  useBotAnswer,
  type BotStatusKind,
} from "@mobile/ui/bots";
import { BotQuestionSheet } from "@mobile/ui/BotQuestionSheet";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { PickRow } from "@mobile/ui/PickRow";
import { Card, EmptyState } from "@mobile/ui/primitives";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { SplitDetailPlaceholder, useSplitPane } from "@mobile/ui/split-pane-context";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";

const LazySessionDetailView = lazy(() =>
  import("../session/[sessionId]").then((m) => ({ default: m.SessionDetailView })),
);

function parseInitialInspector(tabParam: string | undefined): {
  open: boolean;
  tab: InspectorTab;
  setupSection: SetupSection;
} {
  switch ((tabParam ?? "").toLowerCase()) {
    case "work":
    case "home":
      return { open: true, tab: "work", setupSection: "settings" };
    case "duties":
      return { open: true, tab: "duties", setupSection: "settings" };
    case "setup":
    case "settings":
      return { open: true, tab: "setup", setupSection: "settings" };
    case "role":
      return { open: true, tab: "setup", setupSection: "role" };
    case "memory":
      return { open: true, tab: "setup", setupSection: "memory" };
    default:
      return { open: false, tab: "work", setupSection: "settings" };
  }
}

/**
 * Chat-first Bot Detail + Inspector Bottom Sheet (V2.1 / SuperDesign 45.07 + PRO-638):
 * - Slim persistent header: `←`, Avatar, `Name · Role`, active session label & live `$` spend,
 *   Pause/Resume button, and prominent `Inspector` button.
 * - Default Chat-first main view with inline `Needs you` action card(s) pinned at top when pending,
 *   multi-session switcher & open-conversation cards, and docked quick prompt bar.
 * - Toggleable `Inspector` bottom sheet housing `Work` (including proactive `Look around`
 *   Suggestions with 1-tap Start/Dismiss, Backlog, Handoffs), `Duties`, and `Setup` (Settings · Role · Memory).
 */
export interface BotDetailViewProps {
  botId: string;
  name?: string;
  item?: string;
  tab?: string;
  sessionId?: string;
  tabId?: string;
  sessionTitle?: string;
  compose?: string;
  embedded?: boolean;
  onDeleted?: () => void;
}

export default function BotScreen() {
  const params = useLocalSearchParams<{
    botId: string;
    name?: string;
    item?: string;
    tab?: string;
    sessionId?: string;
    tabId?: string;
    sessionTitle?: string;
    compose?: string;
  }>();
  return (
    <BotDetailView
      botId={params.botId}
      name={params.name}
      item={params.item}
      tab={params.tab}
      sessionId={params.sessionId}
      tabId={params.tabId}
      sessionTitle={params.sessionTitle}
      compose={params.compose}
    />
  );
}

export function BotDetailView({
  botId: propBotId,
  name: propName,
  item: propItem,
  tab: propTab,
  sessionId: propSessionId,
  tabId: propTabId,
  sessionTitle: propSessionTitle,
  compose: propCompose,
  embedded = false,
  onDeleted,
}: BotDetailViewProps) {
  const params = {
    botId: propBotId,
    name: propName,
    item: propItem,
    tab: propTab,
    sessionId: propSessionId,
    tabId: propTabId,
    sessionTitle: propSessionTitle,
    compose: propCompose,
  };
  const split = useSplitPane();
  const isEmbedded = embedded || split.isEmbeddedInSplit;
  const app = useApp();
  const words = useHostWords();
  const router = useRouter();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const bottomInset = Math.max(insets.bottom, isEmbedded ? tabBarInset : 0);
  const host = app.activeHost;
  const home = useBotHome(app.api, host?.id, params.botId, app.connectionEpoch, app.sessions);
  const overview = useBotsOverview(app.api, host?.id, app.connectionEpoch, app.sessions);
  const manageApi = resolveBotsManageApi(app.api);
  const manage = useBotManageDetail({
    api: manageApi,
    botId: params.botId ?? null,
    duties: home.value?.duties ?? [],
    enabled: Boolean(host && home.offered === true),
  });
  const fleet = useBotsFleetManage({
    api: manageApi,
    enabled: Boolean(host && home.offered === true),
  });
  const connected = connectionUsable(useConnectionState(app));
  const answers = useBotAnswer(app.api, () => void home.refresh());
  const pull = usePullRefresh(async () => {
    await Promise.all([
      home.refresh(),
      manage.supported ? manage.refresh() : Promise.resolve(),
      fleet.supported ? fleet.refresh() : Promise.resolve(),
    ]);
  });

  const initialInspector = parseInitialInspector(params.tab);
  const [inspectorOpen, setInspectorOpen] = useState(initialInspector.open);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(initialInspector.tab);
  const [setupSection, setSetupSection] = useState<SetupSection>(initialInspector.setupSection);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    params.sessionId ?? null,
  );
  const [openQuestionNumber, setOpenQuestionNumber] = useState<number | null>(() =>
    params.item ? Number(params.item) : null,
  );
  const [switching, setSwitching] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [promptFeedback, setPromptFeedback] = useState<{
    tone: "success" | "danger";
    text: string;
  } | null>(null);

  const value = home.value;
  const bot = value?.bot;
  const name = bot?.name ?? params.name ?? "Bot";
  const now = useNow();

  const botsById = useMemo(
    () => new Map((overview.value?.bots.bots ?? []).map((each) => [each.id, each])),
    [overview.value],
  );
  const moveTargets = useMemo(
    () => buildMoveTargets(app.hosts, host?.id, words.This),
    [app.hosts, host?.id, words.This],
  );

  const items = value?.items.items ?? [];
  const asking = items.filter((item) => item.state === "needsYou" && item.question);
  const chats = value?.chats ?? [];
  const anyChatRunning = chats.some((c) => c.running);
  const anyItemInProgress = items.some((i) => i.state === "inProgress");

  const botStatusKind: BotStatusKind = bot?.paused
    ? "paused"
    : asking.length > 0
      ? "needsYou"
      : anyChatRunning || anyItemInProgress
        ? "working"
        : "quiet";
  const botStatusDot: BotStatusKind | null = botStatusKind === "quiet" ? null : botStatusKind;

  const botSpendUsd = useMemo(() => {
    if (!manage.spend || !bot) return null;
    const entry = manage.spend.bots.find((each) => each.botId === bot.id);
    if (entry) return entry.usd;
    return Number.isFinite(manage.spend.totalUsd) ? manage.spend.totalUsd : null;
  }, [manage.spend, bot]);

  const activeChat: BotChat | null = useMemo(() => {
    if (chats.length === 0) return null;
    if (selectedSessionId) {
      const matched = chats.find((c) => c.sessionId === selectedSessionId);
      if (matched) return matched;
    }
    return chats.find((c) => c.home) ?? chats[0] ?? null;
  }, [chats, selectedSessionId]);

  const activeSessionLabel = activeChat
    ? activeChat.home
      ? "Home chat"
      : activeChat.title
    : params.sessionTitle || "Home chat";

  const openSuggestionsCount = manage.suggestions.filter((s) => s.state === "open").length;
  const botFixes = value?.fixes ?? manage.suggestionsResult?.fixes ?? [];
  const fixesSummary = useMemo(
    () => partitionBotFixes(botFixes, value?.appliedFixesCount ?? manage.suggestionsResult?.appliedCount),
    [botFixes, value?.appliedFixesCount, manage.suggestionsResult?.appliedCount],
  );
  const activeCheckIn = useMemo(
    () => selectBotCheckIn({ checkIn: value?.checkIn, chats, items }),
    [value?.checkIn, chats, items],
  );
  const hasFixes = Boolean(
    fixesSummary.needsYou || fixesSummary.moreNeedsYou.length > 0 || fixesSummary.suggested.length > 0 || fixesSummary.appliedCount > 0,
  );
  const fixesRowValue = fixesSummary.needsYou
    ? "Needs you"
    : fixesSummary.suggested.length > 0
      ? `${fixesSummary.suggested.length} suggested`
      : fixesSummary.appliedCount > 0
        ? `${fixesSummary.appliedCount} applied`
        : "";
  const openItemsCount = items.filter(
    (item) => item.state === "inProgress" || item.state === "waiting" || item.state === "planned",
  ).length;
  const inspectorBadgeCount = openSuggestionsCount;

  const botSessions = useMemo(() => {
    if (!bot) return [];
    const botNeedsEntries = (overview.value?.needsYou.entries ?? []).filter(
      (e) => e.botId === bot.id,
    );
    const botTeamLine = (overview.value?.team ?? []).find((l) => l.botId === bot.id);
    return buildBotSessions({
      bot,
      chats,
      needsYouEntries: botNeedsEntries,
      needsYouCount: asking.length,
      teamLine: botTeamLine,
      appSessions: app.sessions ?? [],
    });
  }, [bot, chats, overview.value, asking.length, app.sessions]);

  const togglePause = () => {
    if (!bot) return;
    const act = bot.paused ? app.api.resumeBot(bot.id) : app.api.pauseBot(bot.id);
    setSwitching(true);
    void act
      .then(() => home.refresh())
      .catch((cause: unknown) =>
        Alert.alert(
          bot.paused ? `Could not resume ${bot.name}` : `Could not pause ${bot.name}`,
          screenMessage(cause, `Couldn’t reach ${words.the}. Try again once it is connected.`),
        ),
      )
      .finally(() => setSwitching(false));
  };

  const openChat = (sessionId: string, tabId: string | null, title: string) => {
    if (!host) return;
    router.push({
      pathname: "/session/[sessionId]",
      params: { sessionId, ...(tabId ? { tabId } : {}), hostId: host.id, title },
    });
  };

  const openNewDuty = () => {
    if (!bot) return;
    router.push({
      pathname: "/bot/duty",
      params: { botId: bot.id, botName: bot.name },
    });
  };

  const openEditDuty = (duty: BotDuty) => {
    if (!bot) return;
    router.push({
      pathname: "/bot/duty",
      params: {
        botId: bot.id,
        botName: bot.name,
        dutyId: duty.id,
        name: duty.name,
        enabled: duty.enabled ? "1" : "0",
        scheduleKind: duty.schedule.kind,
        preset: duty.schedule.preset ?? "daily",
        cron: duty.schedule.cron ?? "",
        hour: String(duty.schedule.hour ?? 9),
        minute: String(duty.schedule.minute ?? 0),
        weekdays: (duty.schedule.weekdays ?? []).join(","),
        events: duty.events ? "1" : "0",
      },
    });
  };

  const sendQuickPrompt = async () => {
    const clean = quickPrompt.trim();
    if (!clean || !bot) return;
    setPromptFeedback(null);
    const res = await manage.itemGive(clean, { start: true });
    if (!res.ok) {
      setPromptFeedback({ tone: "danger", text: res.message });
      return;
    }
    setQuickPrompt("");
    setPromptFeedback({ tone: "success", text: `Sent to ${bot.name}'s Home chat.` });
    void home.refresh();
  };

  const handleCheckInNow =
    bot && activeCheckIn && typeof app.api?.botsCheckInNow === "function"
      ? async () => {
          const res = await app.api.botsCheckInNow({
            id: bot.id,
            ...(activeCheckIn.id ? { checkInId: activeCheckIn.id } : {}),
            ...(activeCheckIn.sessionId ? { sessionId: activeCheckIn.sessionId } : {}),
          });
          if (res.ok) void home.refresh();
          return res.ok ? { ok: true as const } : { ok: false as const, message: res.message };
        }
      : undefined;

  const handleCheckInCancel =
    bot && activeCheckIn && typeof app.api?.botsCheckInCancel === "function"
      ? async () => {
          const res = await app.api.botsCheckInCancel({
            id: bot.id,
            ...(activeCheckIn.id ? { checkInId: activeCheckIn.id } : {}),
            ...(activeCheckIn.sessionId ? { sessionId: activeCheckIn.sessionId } : {}),
          });
          if (res.ok) void home.refresh();
          return res.ok ? { ok: true as const } : { ok: false as const, message: res.message };
        }
      : undefined;

  const handleDismissFix =
    bot && typeof app.api?.botsFixDismiss === "function"
      ? async (fix: BotFix) => {
          const res = await app.api.botsFixDismiss({ id: fix.botId ?? bot.id, fixId: fix.id });
          if (res.ok) void Promise.all([home.refresh(), manage.supported ? manage.refresh() : Promise.resolve()]);
          return res.ok ? { ok: true as const } : { ok: false as const, message: res.message };
        }
      : undefined;

  const openInspector = (tab: InspectorTab = "work", section?: SetupSection) => {
    setInspectorTab(tab);
    if (section) setSetupSection(section);
    setInspectorOpen(true);
  };

  const sheetItem =
    openQuestionNumber !== null
      ? (items.find(
          (item) =>
            item.number === openQuestionNumber && item.state === "needsYou" && item.question,
        ) ?? null)
      : null;

  const sessionRows = botSessions.filter((session) => !session.synthetic);

  const embedsLiveChat = Boolean(isEmbedded && value && activeChat && host && params.compose !== "1");
  const isCompactFoldable = isEmbedded && split.formFactor === "foldable";

  return (
    <KeyboardAvoidingView
      style={[styles.page, { backgroundColor: palette.page, paddingTop: insets.top }]}
      behavior={keyboardAvoidingBehavior()}
      enabled={!embedsLiveChat}
    >
      {isEmbedded ? null : <Stack.Screen options={{ title: name, headerShown: false }} />}

      {/* Slim Persistent Header (SuperDesign 45.07) */}
      <View
        testID="bot-detail-header"
        style={[styles.header, isCompactFoldable && styles.headerCompact, { borderBottomColor: palette.border }]}
      >
        {isEmbedded ? (
          split.onToggleSidebar ? (
            <GlassIconButton
              testID="split-sidebar-toggle"
              label={split.sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
              size={isCompactFoldable ? 36 : 40}
              icon={split.sidebarCollapsed
                ? <PanelLeftOpen size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />
                : <PanelLeftClose size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />}
              onPress={split.onToggleSidebar}
            />
          ) : null
        ) : (
          <GlassIconButton
            label="Back"
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={1.8} />}
            onPress={() => router.back()}
          />
        )}
        {bot ? <BotAvatar bot={bot} size={isCompactFoldable ? 30 : 34} dot={botStatusDot} /> : null}
        <View style={styles.titles}>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[styles.nameLine, { color: palette.ink }]}
          >
            {name}
            {bot?.roleTitle && !isCompactFoldable ? (
              <Text style={[styles.roleInline, { color: palette.muted }]}>
                {` · ${bot.roleTitle}`}
              </Text>
            ) : null}
          </Text>
          <View style={styles.subLine}>
            <BotStatusDot kind={botStatusKind} size={6} />
            <Text
              testID="bot-header-session"
              numberOfLines={1}
              style={[styles.sessionMeta, { color: palette.muted }]}
            >
              {embedsLiveChat ? (bot?.paused ? `Paused · ${activeSessionLabel}` : activeSessionLabel) : botStatusLabel(botStatusKind)}
            </Text>
            {botSpendUsd !== null && botSpendUsd > 0 ? (
              <Text
                testID="bot-header-spend"
                style={[styles.spendMeta, { color: palette.faint }]}
              >
                {`· ${formatSpendUsd(botSpendUsd)} today`}
              </Text>
            ) : null}
          </View>
        </View>

        {bot ? (
          <GlassIconButton
            testID="bot-pause"
            label={bot.paused ? `Resume ${bot.name}` : `Pause ${bot.name}`}
            size={isCompactFoldable ? 36 : 40}
            disabled={switching || !connected}
            icon={
              bot.paused ? (
                <Play size={16} color={palette.ink} strokeWidth={1.8} />
              ) : (
                <Pause size={16} color={palette.ink} strokeWidth={1.8} />
              )
            }
            onPress={togglePause}
          />
        ) : null}

        {/* Beside a live conversation its work and settings are behind this button; on the phone they are rows on the page. */}
        {bot && embedsLiveChat ? (
          <GlassIconButton
            testID="bot-inspector-button"
            label={inspectorBadgeCount > 0 ? `Work, duties and settings of ${bot.name}, ${inspectorBadgeCount} to review` : `Work, duties and settings of ${bot.name}`}
            size={isCompactFoldable ? 36 : 40}
            icon={<SlidersHorizontal size={17} color={palette.ink} strokeWidth={1.9} />}
            onPress={() => openInspector(inspectorTab)}
          />
        ) : null}
      </View>

      {/* Default Chat-First Canvas: on tablets/iPad/foldables embed the live conversation directly */}
      {embedsLiveChat && value && activeChat && host ? (
        <View testID="bot-embedded-live-chat" style={styles.embeddedChatRoot}>
          {value.bot.paused || asking.length > 0 || chats.length > 1 || openSuggestionsCount > 0 || activeCheckIn ? (
            <View style={[styles.embeddedChatTopStrip, isCompactFoldable && styles.embeddedChatTopStripCompact, { borderBottomColor: palette.border }]}>
              {value.bot.paused ? (
                <Card style={styles.paused}>
                  <Text style={[styles.pausedText, { color: palette.ink }]}>
                    {`Paused ${ago(value.bot.paused.at, now) === "now" ? "just now" : `${ago(value.bot.paused.at, now)} ago`}. Duties do not wake, but ${value.bot.name} still answers you in chat.`}
                  </Text>
                  <Pressable hitSlop={2}
                    accessibilityRole="button"
                    onPress={togglePause}
                    disabled={!connected}
                    style={styles.resumeLink}
                  >
                    <Text style={[styles.link, { color: palette.link }]}>
                      {`Resume ${value.bot.name}`}
                    </Text>
                  </Pressable>
                </Card>
              ) : null}

              {chats.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.sessionPills}
                >
                  {chats.map((chat) => {
                    const selected = activeChat.sessionId === chat.sessionId;
                    const chipLabel = chat.home ? "Home chat" : chat.title;
                    return (
                      <Pressable
                        key={chat.sessionId}
                        testID={`bot-session-pill-${chat.sessionId}`}
                        accessibilityRole="tab"
                        accessibilityState={{ selected }}
                        onPress={() => setSelectedSessionId(chat.sessionId)}
                        style={[
                          styles.sessionPill,
                          {
                            backgroundColor: selected ? palette.selected : "transparent",
                            borderColor: "transparent",
                          },
                        ]}
                      >
                        <BotStatusDot kind={chat.running ? "working" : "quiet"} size={6} />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.sessionPillText,
                            {
                              color: selected ? palette.ink : palette.muted,
                              fontWeight: selected ? "600" : "400",
                            },
                          ]}
                        >
                          {chipLabel}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              {asking.length > 0 ? (
                <Pressable
                  testID="bot-inline-needs-you"
                  accessibilityRole="button"
                  accessibilityLabel={`${asking.length} pending question${asking.length === 1 ? "" : "s"} from ${value.bot.name}`}
                  onPress={() => setOpenQuestionNumber(asking[0]!.number)}
                  style={({ pressed }) => [
                    styles.teaserBanner,
                    {
                      backgroundColor: "transparent",
                      borderColor: `${palette.warning}55`,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <BotStatusDot kind="needsYou" size={7} />
                  <Text numberOfLines={1} style={[styles.teaserText, { color: palette.ink }]}>
                    {asking.length === 1
                      ? (asking[0]!.question?.text || asking[0]!.title || `${value.bot.name} needs your answer`)
                      : `${asking.length} items need your answer`}
                  </Text>
                  <Text style={[styles.teaserAction, { color: palette.warning }]}>Answer</Text>
                  <ChevronRight size={15} color={palette.warning} />
                </Pressable>
              ) : null}

              {openSuggestionsCount > 0 ? (
                <Pressable
                  testID="bot-suggestions-teaser"
                  accessibilityRole="button"
                  accessibilityLabel={`Review ${openSuggestionsCount} suggestions`}
                  onPress={() => openInspector("work")}
                  style={({ pressed }) => [
                    styles.teaserBanner,
                    {
                      backgroundColor: "transparent",
                      borderColor: `${palette.info}44`,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <Sparkles size={15} color={palette.info} strokeWidth={2} />
                  <Text numberOfLines={1} style={[styles.teaserText, { color: palette.ink }]}>
                    {`${openSuggestionsCount} suggestion${openSuggestionsCount === 1 ? "" : "s"} ready`}
                  </Text>
                  <Text style={[styles.teaserAction, { color: palette.info }]}>Review</Text>
                  <ChevronRight size={15} color={palette.info} />
                </Pressable>
              ) : null}

              {activeCheckIn ? (
                <BotCheckInLine
                  checkIn={activeCheckIn}
                  now={now}
                  canDrive={manage.canDrive}
                  connected={connected}
                  onCheckNow={handleCheckInNow}
                  onCancel={handleCheckInCancel}
                />
              ) : null}
            </View>
          ) : null}

          <View style={styles.embeddedChatBody}>
            <Suspense
              fallback={
                <SplitDetailPlaceholder
                  title="Opening conversation…"
                  detail={`Loading ${activeSessionLabel} with ${value.bot.name}.`}
                />
              }
            >
              <LazySessionDetailView
                key={`${host.id}:${activeChat.sessionId}`}
                sessionId={activeChat.sessionId}
                tabId={activeChat.tabId ?? undefined}
                hostId={host.id}
                title={activeChat.title}
                embedded
                hideHeader
              />
            </Suspense>
          </View>
        </View>
      ) : (
        <ScrollView
          style={styles.page}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            { paddingBottom: manage.supported && manage.canDrive ? 18 : bottomInset + 32 },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={pull.refreshing}
              onRefresh={pull.onRefresh}
              tintColor={palette.accent}
            />
          }
        >
        {home.offered === false ? (
          <EmptyState title="Bots are off" detail={botsOffDetail(app.activeHost?.platform)} />
        ) : !value ? (
          home.error ? (
            <EmptyState title="Bot unavailable" detail={home.error} />
          ) : (
            <EmptyState busy title={`Loading ${name}`} detail={`Reading from ${words.your}.`} />
          )
        ) : (
          <View testID="bot-chat-first-view" style={styles.sectionStack}>
            {value.bot.paused ? (
              <Card style={styles.paused}>
                <Text style={[styles.pausedText, { color: palette.ink }]}>
                  {`Paused ${ago(value.bot.paused.at, now) === "now" ? "just now" : `${ago(value.bot.paused.at, now)} ago`}${value.bot.paused.by === "owner" ? " by you" : ""}. Duties do not wake, but ${value.bot.name} still answers you in chat.`}
                </Text>
                <Pressable hitSlop={2}
                  accessibilityRole="button"
                  onPress={togglePause}
                  disabled={!connected}
                  style={styles.resumeLink}
                >
                  <Text style={[styles.link, { color: palette.link }]}>
                    {`Resume ${value.bot.name}`}
                  </Text>
                </Pressable>
              </Card>
            ) : null}

            {/* Inline Needs You Action Cards pinned at top of Chat when pending */}
            {asking.length > 0 ? (
              <View testID="bot-inline-needs-you" style={styles.needsYouStack}>
                <NeedsYouHeading count={asking.length} />
                {asking.map((item) => (
                  <BotQuestionCard
                    key={item.number}
                    bot={value.bot}
                    item={item}
                    busy={answers.answering === `${value.bot.id}:${item.number}`}
                    disabled={!connected || answers.answering !== null}
                    error={answers.errors[`${value.bot.id}:${item.number}`]}
                    onAnswer={(index) =>
                      void answers.answer(value.bot, item, { answer: index })
                    }
                    onOpen={() => setOpenQuestionNumber(item.number)}
                  />
                ))}
              </View>
            ) : null}

            {/* Single quiet check-in status line when scheduled (never repeated). */}
            {activeCheckIn ? (
              <BotCheckInLine
                checkIn={activeCheckIn}
                now={now}
                canDrive={manage.canDrive}
                connected={connected}
                onCheckNow={handleCheckInNow}
                onCancel={handleCheckInCancel}
              />
            ) : null}

            {/* Every conversation it has, its home chat first: a press opens one. */}
            {sessionRows.length > 0 ? (
              <>
                <BotSection>Conversations</BotSection>
                <Card testID="bot-conversations">
                  {sessionRows.map((session, idx) => (
                    <BotSessionRow
                      key={session.key}
                      session={session}
                      now={now}
                      first={idx === 0}
                      onPress={() => {
                        if (session.sessionId) openChat(session.sessionId, session.tabId, session.title);
                      }}
                    />
                  ))}
                </Card>
              </>
            ) : (
              <EmptyState
                title={`Give ${value.bot.name} its first task`}
                detail={manage.supported && manage.canDrive
                  ? "Write it below. Its conversations and what it asks you show here."
                  : `Open ${value.bot.name} on ${words.your} to start its home chat.`}
              />
            )}

            <BotSection>{`About ${value.bot.name}`}</BotSection>
            <Card>
              {hasFixes ? <PickRow testID="bot-fixes-row" first label="Fixes" value={fixesRowValue} onPress={() => openInspector("work")} /> : null}
              {openSuggestionsCount > 0 ? <PickRow testID="bot-suggestions-teaser" first={!hasFixes} label="Suggestions" value={`${openSuggestionsCount} to review`} onPress={() => openInspector("work")} /> : null}
              <PickRow testID="quick-open-work" first={!hasFixes && openSuggestionsCount === 0} label="Work" value={openItemsCount > 0 ? `${openItemsCount} open` : ""} onPress={() => openInspector("work")} />
              <PickRow testID="quick-open-duties" label="Duties" value={value.duties.length > 0 ? String(value.duties.length) : ""} onPress={() => openInspector("duties")} />
              <PickRow testID="quick-open-setup" label="Role, memory and settings" value="" onPress={() => openInspector("setup", "settings")} />
            </Card>

            {promptFeedback ? (
              <Text
                testID="bot-quick-prompt-feedback"
                accessibilityLiveRegion="polite"
                style={[
                  styles.feedbackText,
                  {
                    color:
                      promptFeedback.tone === "danger" ? palette.danger : palette.success,
                  },
                ]}
              >
                {promptFeedback.text}
              </Text>
            ) : null}
          </View>
        )}

        {value && home.error ? (
          <Text style={[styles.error, { color: palette.danger }]}>{home.error}</Text>
        ) : null}
        </ScrollView>
      )}

      {/* Docked Chat-first Quick Composer (omitted when live embedded chat already renders the full composer) */}
      {!embedsLiveChat && value && manage.supported && manage.canDrive ? (
        <View
          style={[
            styles.composerDock,
            {
              backgroundColor: palette.page,
              borderTopColor: palette.border,
              paddingBottom: Math.max(bottomInset, 12),
            },
          ]}
        >
          <View
            style={[
              styles.composerBox,
              { backgroundColor: palette.raised, borderColor: "transparent" },
            ]}
          >
            <TextInput
              testID="bot-quick-prompt-input"
              accessibilityLabel={`Message ${value.bot.name}`}
              value={quickPrompt}
              onChangeText={(next) => {
                setQuickPrompt(next);
                setPromptFeedback(null);
              }}
              placeholder={
                params.compose === "1"
                  ? `Start a new task with ${value.bot.name}…`
                  : `Message ${value.bot.name}…`
              }
              placeholderTextColor={palette.faint}
              editable={!manage.mutating}
              style={[styles.composerInput, { color: palette.ink }]}
            />
            <Pressable hitSlop={5}
              testID="bot-quick-prompt-send"
              accessibilityRole="button"
              accessibilityLabel={`Send to ${value.bot.name}`}
              disabled={!connected || manage.mutating || !quickPrompt.trim()}
              onPress={() => void sendQuickPrompt()}
              style={({ pressed }) => [
                styles.composerSend,
                {
                  backgroundColor:
                    connected && !manage.mutating && quickPrompt.trim()
                      ? palette.accent
                      : palette.raised,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <ArrowUp
                size={16}
                color={
                  connected && !manage.mutating && quickPrompt.trim()
                    ? palette.accentInk
                    : palette.faint
                }
                strokeWidth={2.2}
              />
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Question Answer Bottom Sheet */}
      {openQuestionNumber !== null && bot ? (
        <BotQuestionSheet
          bot={bot}
          item={sheetItem}
          connected={connected}
          busy={answers.answering === `${bot.id}:${openQuestionNumber}`}
          error={answers.errors[`${bot.id}:${openQuestionNumber}`]}
          onAnswer={(reply) =>
            sheetItem
              ? answers.answer(bot, sheetItem, reply)
              : Promise.resolve({ ok: false, message: `${bot.name} no longer asks this.` })
          }
          onClose={() => setOpenQuestionNumber(null)}
        />
      ) : null}

      {/* Inspector Bottom Sheet (Work · Duties · Setup) */}
      {value ? (
        <BotInspectorSheet
          visible={inspectorOpen}
          tab={inspectorTab}
          setupSection={setupSection}
          home={value}
          statusDot={botStatusDot}
          spendUsd={botSpendUsd}
          now={now}
          connected={connected}
          manage={manage}
          fleet={fleet}
          botsById={botsById}
          moveTargets={moveTargets}
          onTabChange={setInspectorTab}
          onSetupSectionChange={setSetupSection}
          onNewDuty={openNewDuty}
          onEditDuty={openEditDuty}
          onRefreshHome={() => void home.refresh()}
          onDismissFix={handleDismissFix}
          onDeleted={() => {
            if (isEmbedded) {
              onDeleted?.();
            } else {
              router.back();
            }
          }}
          onClose={() => setInspectorOpen(false)}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  embeddedChatRoot: { flex: 1, minHeight: 0 },
  embeddedChatTopStrip: { paddingHorizontal: 16, paddingVertical: 10, gap: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  embeddedChatTopStripCompact: { paddingHorizontal: 12, paddingVertical: 6, gap: 6 },
  embeddedChatBody: { flex: 1, minHeight: 0 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerCompact: {
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 4,
    paddingBottom: 7,
  },
  titles: { flex: 1, gap: 2 },
  nameLine: { fontSize: 16, fontWeight: "600" },
  roleInline: { ...typography.body, fontWeight: "400" },
  subLine: { flexDirection: "row", alignItems: "center", gap: 5 },
  sessionMeta: { flexShrink: 1, ...typography.support },
  spendMeta: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  content: { paddingHorizontal: 16, paddingTop: 12, gap: 12 },
  sectionStack: { gap: 12 },
  needsYouStack: { gap: 8 },
  paused: { padding: 14, gap: 8 },
  pausedText: { ...typography.body },
  resumeLink: { alignSelf: "flex-start", minHeight: 40, justifyContent: "center" },
  link: { ...typography.body, fontWeight: "600" },
  sessionPills: { flexDirection: "row", gap: 8, paddingVertical: 2 },
  sessionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 190,
  },
  sessionPillText: { ...typography.body },
  teaserBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 13,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: 1,
  },
  teaserText: { flex: 1, ...typography.body, fontWeight: "600" },
  teaserAction: { ...typography.body, fontWeight: "600" },
  feedbackText: { ...typography.body, fontWeight: "500", textAlign: "center" },
  error: { ...typography.body, textAlign: "center" },
  composerDock: {
    paddingHorizontal: 14,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composerBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
  },
  composerInput: {
    flex: 1,
    fontSize: 15,
    minHeight: 34,
  },
  composerSend: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
});
