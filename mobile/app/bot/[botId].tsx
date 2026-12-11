import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Ellipsis,
  MessageSquare,
  Pause,
  Play,
  Plus,
} from "lucide-react-native";
import { ago, dutyOutcome, dutyWhen, type BotDuty, type BotHome, type BotItem } from "@mobile/data/bots";
import {
  BOTS_MANAGE_FORBIDDEN_MESSAGE,
  useBotManageDetail,
  useBotsFleetManage,
} from "@mobile/data/use-bots-manage";
import { BotBacklogPanel } from "@mobile/components/bots/BotBacklogPanel";
import { BotDutiesPanel } from "@mobile/components/bots/BotDutiesPanel";
import { BotHandoffsPanel } from "@mobile/components/bots/BotHandoffsPanel";
import { BotManageSheet } from "@mobile/components/bots/BotManageSheet";
import { BotMarkdownEditor } from "@mobile/components/bots/BotMarkdownEditor";
import { BotSettingsPanel } from "@mobile/components/bots/BotSettingsPanel";
import { BotToggleSwitch } from "@mobile/components/bots/BotToggleSwitch";
import {
  buildMoveTargets,
  formatBytesLimit,
  resolveBotsManageApi,
} from "@mobile/components/bots/helpers";
import { useApp } from "@mobile/state/AppProvider";
import { useBotHome, useBotsOverview, useNow } from "@mobile/state/bots";
import { botsOffDetail, useHostWords, type HostWords } from "@mobile/state/host-words";
import { connectionUsable, useConnectionState } from "@mobile/state/connection-view";
import { screenMessage } from "@mobile/transport/connection-errors";
import { BotAvatar, BotQuestionCard, BotSection, NeedsYouHeading, useBotAnswer } from "@mobile/ui/bots";
import { BotQuestionSheet } from "@mobile/ui/BotQuestionSheet";
import { GlassIconButton } from "@mobile/ui/glass";
import { Markdown } from "@mobile/ui/Markdown";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { Spinner } from "@mobile/ui/Spinner";
import { useTheme } from "@mobile/ui/theme";

const BASE_PARTS = ["Home", "Chat", "Duties", "Role"] as const;
const MANAGE_PARTS = ["Home", "Chat", "Duties", "Role", "Memory", "Settings"] as const;
type Part = (typeof MANAGE_PARTS)[number];

/** Where a bot "runs on", in words; a place a newer Mac writes is shown as itself. */
const runsOn = (place: string, words: HostWords) => (place === "thisMac" ? words.This : place);

/**
 * A bot's home on the phone (23.08 + PRO-638): Home/Backlog, Chat, Duties,
 * Role & Team Brief editors, Memory editor, and Settings (Spend, Quiet Hours,
 * Slack/Telegram bridges, Handoffs, Edit/Move/Delete).
 */
export default function BotScreen() {
  const params = useLocalSearchParams<{
    botId: string;
    name?: string;
    item?: string;
    tab?: string;
  }>();
  const app = useApp();
  const words = useHostWords();
  const router = useRouter();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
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

  const initialPart = (): Part => {
    if (params.tab && (MANAGE_PARTS as readonly string[]).includes(params.tab)) {
      return params.tab as Part;
    }
    return "Home";
  };
  const [part, setPart] = useState<Part>(initialPart);
  const [open, setOpen] = useState<number | null>(() => (params.item ? Number(params.item) : null));
  const [switching, setSwitching] = useState(false);
  const [manageSheetOpen, setManageSheetOpen] = useState(false);
  const [selectedPlace, setSelectedPlace] = useState<string | null>(null);
  const [quickNote, setQuickNote] = useState("");
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const value = home.value;
  const bot = value?.bot;
  const name = bot?.name ?? params.name ?? "Bot";
  const now = useNow();

  const parts: readonly Part[] = manage.supported ? MANAGE_PARTS : BASE_PARTS;

  // Keep selected part valid when botsManage capability toggles off.
  useEffect(() => {
    if (!manage.supported && (part === "Memory" || part === "Settings")) {
      setPart("Home");
    }
  }, [manage.supported, part]);

  const botsById = useMemo(
    () => new Map((overview.value?.bots.bots ?? []).map((each) => [each.id, each])),
    [overview.value],
  );
  const moveTargets = useMemo(
    () => buildMoveTargets(app.hosts, host?.id, words.This),
    [app.hosts, host?.id, words.This],
  );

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

  const sheetItem =
    open !== null
      ? (value?.items.items.find(
          (item) => item.number === open && item.state === "needsYou" && item.question,
        ) ?? null)
      : null;

  const memoryPlaces = manage.memory?.memory.places ?? [];
  const activePlaceKey =
    selectedPlace && memoryPlaces.some((p) => p.key === selectedPlace)
      ? selectedPlace
      : (manage.memory?.memory.workingPlace ?? memoryPlaces[0]?.key ?? "bot");
  const activePlace = memoryPlaces.find((p) => p.key === activePlaceKey) ?? memoryPlaces[0] ?? null;

  const submitQuickNote = async () => {
    const clean = quickNote.trim();
    if (!clean) return;
    setMemoryError(null);
    const res = await manage.writeMemory({
      place: activePlace?.key,
      addNote: clean,
    });
    if (!res.ok) {
      setMemoryError(res.message);
      return;
    }
    setQuickNote("");
  };

  return (
    <View style={[styles.page, { backgroundColor: palette.page, paddingTop: insets.top }]}>
      <Stack.Screen options={{ title: name, headerShown: false }} />
      <View style={styles.header}>
        <GlassIconButton
          label="Back"
          icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={1.8} />}
          onPress={() => router.back()}
        />
        {bot ? <BotAvatar bot={bot} size={36} /> : null}
        <View style={styles.titles}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.name, { color: palette.ink }]}>
            {name}
          </Text>
          {bot ? (
            <Text
              numberOfLines={1}
              style={[
                styles.role,
                { color: bot.paused ? palette.muted : sheetItem ? palette.warning : palette.muted },
              ]}
            >
              {bot.paused
                ? `Paused · ${bot.roleTitle}`
                : `${bot.roleTitle} · ${runsOn(bot.runsOn, words)}`}
            </Text>
          ) : null}
        </View>
        {bot ? (
          <GlassIconButton
            testID="bot-pause"
            label={bot.paused ? `Resume ${bot.name}` : `Pause ${bot.name}`}
            disabled={switching || !connected}
            icon={
              bot.paused ? (
                <Play size={18} color={palette.ink} strokeWidth={1.8} />
              ) : (
                <Pause size={18} color={palette.ink} strokeWidth={1.8} />
              )
            }
            onPress={togglePause}
          />
        ) : null}
        {bot && manage.supported && manage.canDrive ? (
          <GlassIconButton
            testID="bot-actions"
            label={`Manage ${bot.name}`}
            disabled={!connected}
            icon={<Ellipsis size={18} color={palette.ink} strokeWidth={1.8} />}
            onPress={() => setManageSheetOpen(true)}
          />
        ) : null}
      </View>

      <View accessibilityRole="tablist" style={[styles.partsBar, { borderBottomColor: palette.border }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.parts}>
          {parts.map((each) => {
            const on = each === part;
            return (
              <Pressable
                key={each}
                testID={`bot-tab-${each.toLowerCase()}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                onPress={() => setPart(each)}
                style={[styles.part, on && { borderBottomColor: palette.ink }]}
              >
                <Text
                  style={[
                    styles.partText,
                    { color: on ? palette.ink : palette.muted, fontWeight: on ? "600" : "400" },
                  ]}
                >
                  {each}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <ScrollView
        style={styles.page}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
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
        ) : part === "Home" ? (
          <HomePart
            home={value}
            connected={connected}
            answering={answers.answering}
            errors={answers.errors}
            now={now}
            manageSupported={manage.supported}
            canDrive={manage.canDrive}
            mutating={manage.mutating}
            handoffs={manage.handoffs}
            botsById={botsById}
            onAnswer={(item, index) => void answers.answer(value.bot, item, { answer: index })}
            onOpen={setOpen}
            onResume={togglePause}
            onGiveWork={manage.itemGive}
            onComment={manage.itemComment}
            onStop={manage.itemStop}
            onResend={manage.itemResend}
            onReopen={manage.itemReopen}
            onHandoffAction={manage.handoffAction}
            onAfterChange={() => void home.refresh()}
          />
        ) : part === "Chat" ? (
          <ChatPart home={value} onOpen={openChat} />
        ) : part === "Duties" ? (
          manage.supported ? (
            <BotDutiesPanel
              botName={value.bot.name}
              duties={value.duties}
              upcoming={manage.upcomingDuties}
              quietHours={manage.quietHours}
              canDrive={manage.canDrive}
              connected={connected}
              mutating={manage.mutating}
              onNewDuty={openNewDuty}
              onEditDuty={openEditDuty}
              onToggleDuty={manage.dutyToggle}
              onRunNow={manage.dutyRunNow}
              onDeleteDuty={manage.dutyDelete}
              onAfterChange={() => void home.refresh()}
            />
          ) : (
            <DutiesPart home={value} />
          )
        ) : part === "Role" ? (
          manage.supported ? (
            <View style={styles.sectionStack}>
              <BotMarkdownEditor
                testIDPrefix="role"
                title="Standing instructions · ROLE.md"
                fileLabel="ROLE.md"
                metaText={
                  manage.memory?.role
                    ? formatBytesLimit(manage.memory.role.bytes, manage.memory.role.limit)
                    : undefined
                }
                value={
                  manage.memory?.role.text ??
                  ("text" in value.role ? value.role.text : "")
                }
                editable={
                  manage.canDrive &&
                  connected &&
                  (manage.memory?.role.editable ?? true)
                }
                saving={manage.mutating}
                conflict={manage.roleConflict}
                saveLabel="Save Role"
                versions={manage.memory?.role.versions}
                readOnlyNotice={
                  !manage.canDrive ? BOTS_MANAGE_FORBIDDEN_MESSAGE : undefined
                }
                onSave={async (text, opts) => {
                  const res = await manage.writeRole(text, opts);
                  if (res.ok) void home.refresh();
                  return res;
                }}
                onReload={async () => {
                  await Promise.all([manage.refresh(), home.refresh()]);
                }}
                onDismissConflict={manage.clearRoleConflict}
              />

              {fleet.brief ? (
                <BotMarkdownEditor
                  testIDPrefix="brief"
                  title="Shared Team Brief · Every bot reads"
                  fileLabel="TEAM_BRIEF.md"
                  metaText={`${fleet.brief.lines} lines`}
                  value={fleet.brief.text}
                  editable={fleet.canDrive && connected && !fleet.brief.unreadable}
                  saving={fleet.mutating}
                  conflict={fleet.briefConflict}
                  saveLabel="Save Team Brief"
                  footerNote={
                    fleet.brief.outside
                      ? "Edited outside TerminalX — bots read it as informational."
                      : undefined
                  }
                  readOnlyNotice={
                    !fleet.canDrive ? BOTS_MANAGE_FORBIDDEN_MESSAGE : undefined
                  }
                  onSave={(text, opts) => fleet.writeBrief(text, opts)}
                  onReload={() => fleet.refresh()}
                  onDismissConflict={fleet.clearBriefConflict}
                />
              ) : null}
            </View>
          ) : (
            <RolePart home={value} />
          )
        ) : part === "Memory" && manage.supported ? (
          <View testID="bot-memory-tab" style={styles.sectionStack}>
            <BotMarkdownEditor
              testIDPrefix="memory"
              title={`Bot memory · ${activePlace?.path ?? "MEMORY.md"}`}
              fileLabel={activePlace?.path ?? "MEMORY.md"}
              metaText={
                manage.memory
                  ? `${manage.memory.memory.read} / ${manage.memory.memory.budget} lines read`
                  : undefined
              }
              value={activePlace?.text ?? ""}
              editable={manage.canDrive && connected && !manage.memory?.memory.off}
              saving={manage.mutating}
              conflict={manage.memoryConflict}
              saveLabel="Save Memory"
              footerNote={
                manage.memory
                  ? `Saved · ${manage.memory.secrets.length} secret${manage.memory.secrets.length === 1 ? "" : "s"} flagged`
                  : undefined
              }
              readOnlyNotice={
                !manage.canDrive
                  ? BOTS_MANAGE_FORBIDDEN_MESSAGE
                  : manage.memory?.memory.off
                    ? "Memory is turned off for this bot."
                    : undefined
              }
              headerExtra={
                <View>
                  <View
                    style={[
                      styles.memoryToggleRow,
                      { borderBottomColor: palette.border },
                    ]}
                  >
                    <View style={styles.flex1}>
                      <Text style={[styles.memoryToggleTitle, { color: palette.ink }]}>
                        Bot memory active
                      </Text>
                      <Text style={[styles.memoryToggleSub, { color: palette.muted }]}>
                        {`Loaded at chat start · ${value.bot.name} remembers lessons learned`}
                      </Text>
                    </View>
                    <BotToggleSwitch
                      testID="memory-enabled-toggle"
                      label={`Enable ${value.bot.name} memory`}
                      value={!(manage.memory?.memory.off ?? Boolean(value.bot.memoryOff))}
                      disabled={!manage.canDrive || !connected || fleet.mutating}
                      onValueChange={(next) => {
                        void fleet
                          .updateBot(value.bot.id, { memoryOff: !next })
                          .then((res) => {
                            if (res.ok) {
                              void Promise.all([home.refresh(), manage.refresh()]);
                            }
                          });
                      }}
                    />
                  </View>

                  {memoryPlaces.length > 0 ? (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={[
                        styles.placeChips,
                        { backgroundColor: palette.raised, borderBottomColor: palette.border },
                      ]}
                    >
                      {memoryPlaces.map((place) => {
                        const selected = place.key === activePlace?.key;
                        return (
                          <Pressable
                            key={place.key}
                            testID={`memory-place-${place.key}`}
                            accessibilityRole="tab"
                            accessibilityState={{ selected }}
                            onPress={() => setSelectedPlace(place.key)}
                            style={[
                              styles.placeChip,
                              {
                                backgroundColor: selected ? palette.selected : palette.card,
                                borderColor: palette.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.placeChipText,
                                {
                                  color: selected ? palette.ink : palette.muted,
                                  fontWeight: selected ? "600" : "400",
                                },
                              ]}
                            >
                              {place.path}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  ) : null}
                </View>
              }
              onSave={(text, opts) =>
                manage.writeMemory({
                  place: activePlace?.key,
                  text,
                  force: opts?.force,
                })
              }
              onReload={() => manage.refresh()}
              onDismissConflict={manage.clearMemoryConflict}
            />

            {manage.canDrive && !manage.memory?.memory.off ? (
              <Card style={styles.quickNoteCard}>
                <Text style={[styles.quickNoteLabel, { color: palette.muted }]}>
                  QUICK ADD MEMORY NOTE
                </Text>
                <View style={styles.quickNoteRow}>
                  <TextInput
                    testID="memory-quick-note-input"
                    accessibilityLabel="Add memory note"
                    value={quickNote}
                    onChangeText={(text) => {
                      setQuickNote(text);
                      setMemoryError(null);
                    }}
                    placeholder="Remember a preference or rule…"
                    placeholderTextColor={palette.faint}
                    editable={!manage.mutating}
                    style={[
                      styles.quickNoteInput,
                      {
                        backgroundColor: palette.raised,
                        borderColor: palette.border,
                        color: palette.ink,
                      },
                    ]}
                  />
                  <Button
                    testID="memory-quick-note-add"
                    label="Add"
                    size="small"
                    disabled={!connected || manage.mutating || !quickNote.trim()}
                    icon={(color) => <Plus size={14} color={color} />}
                    onPress={() => void submitQuickNote()}
                  />
                </View>
                {memoryError ? (
                  <Text style={[styles.error, { color: palette.danger }]}>{memoryError}</Text>
                ) : null}
              </Card>
            ) : null}
          </View>
        ) : part === "Settings" && manage.supported ? (
          <View style={styles.sectionStack}>
            <BotHandoffsPanel
              handoffs={manage.handoffs}
              botsById={botsById}
              canDrive={manage.canDrive}
              connected={connected}
              mutating={manage.mutating}
              onHandoffAction={manage.handoffAction}
            />
            <BotSettingsPanel
              bot={value.bot}
              spend={manage.spend}
              quietHours={manage.quietHours}
              chatApps={manage.chatApps}
              moveTargets={moveTargets}
              canDrive={manage.canDrive}
              connected={connected}
              mutating={manage.mutating || fleet.mutating}
              onSetQuietHours={manage.setQuietHours}
              onChatAppUpdate={manage.chatAppUpdate}
              onUpdateBot={(patch) => fleet.updateBot(value.bot.id, patch)}
              onMoveBot={(destination) => fleet.moveBot(value.bot.id, destination)}
              onDeleteBot={() => fleet.deleteBot(value.bot.id)}
              onDeleted={() => router.back()}
              onAfterChange={() => void Promise.all([home.refresh(), manage.refresh()])}
            />
          </View>
        ) : null}

        {value && home.error ? (
          <Text style={[styles.error, { color: palette.danger }]}>{home.error}</Text>
        ) : null}
      </ScrollView>

      {open !== null && bot ? (
        <BotQuestionSheet
          bot={bot}
          item={sheetItem}
          connected={connected}
          busy={answers.answering === `${bot.id}:${open}`}
          error={answers.errors[`${bot.id}:${open}`]}
          onAnswer={(reply) =>
            sheetItem
              ? answers.answer(bot, sheetItem, reply)
              : Promise.resolve({ ok: false, message: `${bot.name} no longer asks this.` })
          }
          onClose={() => setOpen(null)}
        />
      ) : null}

      {manageSheetOpen && bot && manage.supported && manage.canDrive ? (
        <BotManageSheet
          bot={bot}
          moveTargets={moveTargets}
          busy={fleet.mutating}
          onEdit={() => setPart("Settings")}
          onMove={async (destination) => {
            const res = await fleet.moveBot(bot.id, destination);
            if (res.ok) await home.refresh();
            return res;
          }}
          onDelete={async () => {
            const res = await fleet.deleteBot(bot.id);
            if (res.ok) router.back();
            return res;
          }}
          onClose={() => setManageSheetOpen(false)}
        />
      ) : null}
    </View>
  );
}

function HomePart({
  home,
  connected,
  answering,
  errors,
  now,
  manageSupported,
  canDrive,
  mutating,
  handoffs,
  botsById,
  onAnswer,
  onOpen,
  onResume,
  onGiveWork,
  onComment,
  onStop,
  onResend,
  onReopen,
  onHandoffAction,
  onAfterChange,
}: {
  home: BotHome;
  connected: boolean;
  answering: string | null;
  errors: Record<string, string>;
  now: number;
  manageSupported: boolean;
  canDrive: boolean;
  mutating: boolean;
  handoffs: ReturnType<typeof useBotManageDetail>["handoffs"];
  botsById: ReadonlyMap<string, Pick<BotHome["bot"], "id" | "name" | "roleTemplateId">>;
  onAnswer(item: BotItem, index: number): void;
  onOpen(number: number): void;
  onResume(): void;
  onGiveWork: ReturnType<typeof useBotManageDetail>["itemGive"];
  onComment: ReturnType<typeof useBotManageDetail>["itemComment"];
  onStop: ReturnType<typeof useBotManageDetail>["itemStop"];
  onResend: ReturnType<typeof useBotManageDetail>["itemResend"];
  onReopen: ReturnType<typeof useBotManageDetail>["itemReopen"];
  onHandoffAction: ReturnType<typeof useBotManageDetail>["handoffAction"];
  onAfterChange(): void;
}) {
  const { palette } = useTheme();
  const items = home.items.items;
  const asking = items.filter((item) => item.state === "needsYou" && item.question);
  const working = items.filter((item) => item.state === "inProgress" || item.state === "waiting");
  const planned = items.filter((item) => item.state === "planned");

  return (
    <>
      {home.bot.paused ? (
        <Card style={styles.paused}>
          <Text style={[styles.pausedText, { color: palette.ink }]}>
            {`Paused ${ago(home.bot.paused.at, now) === "now" ? "just now" : `${ago(home.bot.paused.at, now)} ago`}${home.bot.paused.by === "owner" ? " by you" : ""}. It starts no new work and its duties do not wake; it still answers you in its chat.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={onResume}
            disabled={!connected}
            style={styles.resumeLink}
          >
            <Text style={[styles.link, { color: palette.accent }]}>{`Resume ${home.bot.name}`}</Text>
          </Pressable>
        </Card>
      ) : null}
      {asking.length ? (
        <>
          <NeedsYouHeading count={asking.length} />
          {asking.map((item) => (
            <BotQuestionCard
              key={item.number}
              bot={home.bot}
              item={item}
              busy={answering === `${home.bot.id}:${item.number}`}
              disabled={!connected || answering !== null}
              error={errors[`${home.bot.id}:${item.number}`]}
              onAnswer={(index) => onAnswer(item, index)}
              onOpen={() => onOpen(item.number)}
            />
          ))}
        </>
      ) : null}

      {manageSupported ? (
        <>
          <BotBacklogPanel
            botName={home.bot.name}
            items={items}
            now={now}
            canDrive={canDrive}
            connected={connected}
            mutating={mutating}
            onGiveWork={onGiveWork}
            onComment={onComment}
            onStop={onStop}
            onResend={onResend}
            onReopen={onReopen}
            onAfterChange={onAfterChange}
          />
          <BotHandoffsPanel
            handoffs={handoffs}
            botsById={botsById}
            canDrive={canDrive}
            connected={connected}
            mutating={mutating}
            onHandoffAction={onHandoffAction}
          />
        </>
      ) : (
        <>
          {working.length ? (
            <>
              <BotSection>{`In progress · ${working.length}`}</BotSection>
              <Card>
                {working.map((item, index) => (
                  <ItemRow key={item.number} item={item} first={index === 0} now={now} />
                ))}
              </Card>
            </>
          ) : null}
          {planned.length ? (
            <>
              <BotSection>{`Planned · ${planned.length}`}</BotSection>
              <Card>
                {planned.map((item, index) => (
                  <ItemRow key={item.number} item={item} first={index === 0} now={now} />
                ))}
              </Card>
            </>
          ) : null}
          {!asking.length && !working.length && !planned.length ? (
            <EmptyState
              title="Nothing open"
              detail={`${home.bot.name}'s open work and questions for you show here.`}
            />
          ) : null}
        </>
      )}
    </>
  );
}

function ItemRow({ item, first, now }: { item: BotItem; first: boolean; now: number }) {
  const { palette } = useTheme();
  const last = item.lastActivity?.text;
  const when = ago(item.modified, now);
  return (
    <View
      accessibilityLabel={`#${item.number} ${item.title}`}
      style={[
        styles.item,
        !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
      ]}
    >
      {item.state === "inProgress" ? (
        <Spinner size={18} color={palette.info} />
      ) : (
        <Clock size={18} color={palette.muted} strokeWidth={1.8} />
      )}
      <View style={styles.itemText}>
        <Text numberOfLines={2} style={[styles.itemTitle, { color: palette.ink }]}>
          {item.title}
        </Text>
        <Text numberOfLines={1} style={[styles.itemMeta, { color: palette.muted }]}>
          {[item.state === "waiting" ? "Waiting" : last, when].filter(Boolean).join(" · ")}
        </Text>
      </View>
    </View>
  );
}

function ChatPart({
  home,
  onOpen,
}: {
  home: BotHome;
  onOpen(sessionId: string, tabId: string | null, title: string): void;
}) {
  const words = useHostWords();
  const { palette } = useTheme();
  const now = useNow();
  if (!home.chats.length) {
    return (
      <EmptyState
        title="No chats yet"
        detail={`Open ${home.bot.name} on ${words.your} to start its home chat.`}
      />
    );
  }
  return (
    <Card>
      {home.chats.map((chat, index) => (
        <Pressable
          key={chat.sessionId}
          accessibilityRole="button"
          accessibilityLabel={chat.home ? `Home chat, ${chat.title}` : chat.title}
          onPress={() => onOpen(chat.sessionId, chat.tabId, chat.title)}
          style={({ pressed }) => [
            styles.item,
            index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
            pressed && { backgroundColor: palette.selected },
          ]}
        >
          {chat.running ? (
            <Spinner size={18} color={palette.info} />
          ) : (
            <MessageSquare size={18} color={palette.muted} strokeWidth={1.8} />
          )}
          <View style={styles.itemText}>
            <Text numberOfLines={1} style={[styles.itemTitle, { color: palette.ink }]}>
              {chat.home ? "Home chat" : chat.title}
            </Text>
            <Text numberOfLines={1} style={[styles.itemMeta, { color: palette.muted }]}>
              {[
                chat.duty ? "Duty run" : chat.home ? "Where your answers go" : null,
                ago(chat.modified, now),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
          <ChevronRight size={16} color={palette.muted} />
        </Pressable>
      ))}
    </Card>
  );
}

function DutiesPart({ home }: { home: BotHome }) {
  const words = useHostWords();
  const { palette } = useTheme();
  if (!home.duties.length) {
    return (
      <EmptyState
        title="No duties"
        detail={`Give ${home.bot.name} duties on ${words.your}: what wakes it, and when.`}
      />
    );
  }
  return (
    <>
      <Card>
        {home.duties.map((duty, index) => (
          <View
            key={duty.id}
            accessibilityLabel={`${duty.name}, ${duty.enabled ? "on" : "off"}`}
            style={[
              styles.item,
              index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
            ]}
          >
            <View
              style={[
                styles.state,
                { backgroundColor: duty.enabled ? palette.success : palette.faint },
              ]}
            />
            <View style={styles.itemText}>
              <Text numberOfLines={1} style={[styles.itemTitle, { color: palette.ink }]}>
                {duty.name}
              </Text>
              <Text numberOfLines={1} style={[styles.itemMeta, { color: palette.muted }]}>
                {[dutyWhen(duty), duty.enabled ? dutyOutcome(duty.lastOutcome) : "Off"].join(" · ")}
              </Text>
            </View>
          </View>
        ))}
      </Card>
      <Text style={[styles.footnote, { color: palette.muted }]}>
        Duties are added and changed on {words.your}.
      </Text>
    </>
  );
}

function RolePart({ home }: { home: BotHome }) {
  const words = useHostWords();
  const { palette } = useTheme();
  if ("unreadable" in home.role) {
    return <EmptyState title="Role unavailable" detail={home.role.unreadable} />;
  }
  if (!home.role.text.trim()) {
    return (
      <EmptyState
        title="No role written"
        detail={`${home.bot.name}'s standing instructions show here.`}
      />
    );
  }
  return (
    <>
      <Card style={styles.roleCard}>
        <Markdown text={home.role.text} />
      </Card>
      {home.role.cut ? (
        <Text style={[styles.footnote, { color: palette.muted }]}>
          The rest is on {words.your}.
        </Text>
      ) : null}
      <Text style={[styles.footnote, { color: palette.muted }]}>
        The role is edited on {words.your}.
      </Text>
    </>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 10,
  },
  titles: { flex: 1, gap: 1 },
  name: { fontSize: 18, fontWeight: "700" },
  role: { fontSize: 13 },
  partsBar: { borderBottomWidth: StyleSheet.hairlineWidth },
  parts: { flexDirection: "row", gap: 20, paddingHorizontal: 18 },
  part: {
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 10,
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  partText: { fontSize: 15 },
  content: { paddingHorizontal: 16, paddingTop: 12, gap: 12 },
  sectionStack: { gap: 16 },
  paused: { padding: 14, gap: 8 },
  pausedText: { fontSize: 14, lineHeight: 20 },
  resumeLink: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center" },
  link: { fontSize: 15, fontWeight: "600" },
  item: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  itemText: { flex: 1, gap: 2 },
  itemTitle: { fontSize: 15, fontWeight: "500" },
  itemMeta: { fontSize: 13 },
  state: { width: 8, height: 8, borderRadius: 4 },
  roleCard: { padding: 14 },
  footnote: { fontSize: 13, textAlign: "center" },
  error: { fontSize: 13, textAlign: "center" },
  flex1: { flex: 1 },
  memoryToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  memoryToggleTitle: { fontSize: 15, fontWeight: "600" },
  memoryToggleSub: { fontSize: 12 },
  placeChips: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  placeChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  placeChipText: { fontSize: 12 },
  quickNoteCard: { padding: 14, gap: 8 },
  quickNoteLabel: { fontSize: 11, fontWeight: "600", letterSpacing: 0.7 },
  quickNoteRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  quickNoteInput: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14,
  },
});
