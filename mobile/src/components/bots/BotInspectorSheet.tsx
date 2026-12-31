import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Clock, Plus, X } from "lucide-react-native";
import { ago, dutyOutcome, dutyWhen, type BotDuty, type BotFix, type BotHome, type BotItem } from "@mobile/data/bots";
import type { BotSuggestion } from "@mobile/data/host-api";
import {
  BOTS_MANAGE_FORBIDDEN_MESSAGE,
  formatSpendUsd,
  type UseBotManageDetailResult,
  type UseBotsFleetManageResult,
} from "@mobile/data/use-bots-manage";
import { useHostWords } from "@mobile/state/host-words";
import { BotAvatar, BotSection, type BotStatusKind } from "@mobile/ui/bots";
import { Markdown } from "@mobile/ui/Markdown";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { useTheme } from "@mobile/ui/theme";
import { BotBacklogPanel } from "./BotBacklogPanel";
import { BotDutiesPanel } from "./BotDutiesPanel";
import { BotFixesView, type BotFixActionResult } from "./BotFixesView";
import { BotHandoffsPanel } from "./BotHandoffsPanel";
import { BotMarkdownEditor } from "./BotMarkdownEditor";
import { BotSettingsPanel, type MoveTargetOption } from "./BotSettingsPanel";
import { BotSuggestionsCard } from "./BotSuggestionsCard";
import { BotSegmentedControl, BotToggleSwitch } from "./BotToggleSwitch";
import { formatBytesLimit } from "./helpers";

export type InspectorTab = "work" | "duties" | "setup";
export type SetupSection = "settings" | "role" | "memory";

export interface BotInspectorSheetProps {
  visible: boolean;
  tab: InspectorTab;
  setupSection: SetupSection;
  home: BotHome;
  statusDot: BotStatusKind | null;
  spendUsd: number | null;
  now: number;
  connected: boolean;
  manage: UseBotManageDetailResult;
  fleet: UseBotsFleetManageResult;
  botsById: ReadonlyMap<string, Pick<BotHome["bot"], "id" | "name" | "roleTemplateId">>;
  moveTargets: readonly MoveTargetOption[];
  onTabChange(tab: InspectorTab): void;
  onSetupSectionChange(section: SetupSection): void;
  onNewDuty(): void;
  onEditDuty(duty: BotDuty): void;
  onRefreshHome(): void;
  onDismissFix?(fix: BotFix): Promise<BotFixActionResult> | BotFixActionResult | void;
  onDeleted(): void;
  onClose(): void;
}

/**
 * Toggleable Inspector bottom sheet for Chat-first Bot Detail (SuperDesign 45.07):
 * consolidates `Work` (Look around suggestions + Backlog + Handoffs),
 * `Duties` (CRUD + Schedule timeline), and `Setup` (Settings · Role · Memory).
 */
export function BotInspectorSheet({
  visible,
  tab,
  setupSection,
  home,
  statusDot,
  spendUsd,
  now,
  connected,
  manage,
  fleet,
  botsById,
  moveTargets,
  onTabChange,
  onSetupSectionChange,
  onNewDuty,
  onEditDuty,
  onRefreshHome,
  onDismissFix,
  onDeleted,
  onClose,
}: BotInspectorSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const words = useHostWords();
  const [selectedPlace, setSelectedPlace] = useState<string | null>(null);
  const [quickNote, setQuickNote] = useState("");
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const bot = home.bot;
  const items = home.items.items;
  const botFixes = home.fixes ?? manage.suggestionsResult?.fixes ?? [];
  const appliedFixesCount = home.appliedFixesCount ?? manage.suggestionsResult?.appliedCount;
  const openSuggestionsCount = manage.suggestions.filter((s) => s.state === "open").length;
  const memoryPlaces = manage.memory?.memory.places ?? [];
  const activePlaceKey =
    selectedPlace && memoryPlaces.some((p) => p.key === selectedPlace)
      ? selectedPlace
      : (manage.memory?.memory.workingPlace ?? memoryPlaces[0]?.key ?? "bot");
  const activePlace =
    memoryPlaces.find((p) => p.key === activePlaceKey) ?? memoryPlaces[0] ?? null;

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

  const handleStartSuggestion = (suggestion: BotSuggestion) =>
    manage.itemGive(suggestion.title, {
      ...(suggestion.why ? { summary: suggestion.why } : {}),
      start: true,
    });

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={styles.fill}>
        <Pressable
          testID="bot-inspector-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close"
          onPress={onClose}
          style={[styles.fill, styles.backdrop]}
        />
        <View
          testID="bot-inspector-sheet"
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: palette.page,
              borderColor: palette.border,
              paddingBottom: insets.bottom + 16,
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={onClose}
            style={styles.handleWrap}
          >
            <View style={[styles.handle, { backgroundColor: palette.faint }]} />
          </Pressable>

          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <BotAvatar bot={bot} size={32} dot={statusDot} />
            <View style={styles.headerText}>
              <Text numberOfLines={1} style={[styles.headerTitle, { color: palette.ink }]}>
                {bot.name}
              </Text>
              <Text numberOfLines={1} style={[styles.headerSub, { color: palette.muted }]}>
                {[
                  bot.roleTitle,
                  spendUsd !== null ? `${formatSpendUsd(spendUsd)} today` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
            <Pressable hitSlop={5}
              testID="bot-inspector-close"
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.ink} />
            </Pressable>
          </View>

          <View style={styles.tabBarWrap}>
            <BotSegmentedControl<InspectorTab>
              accessibilityLabel="Inspector sections"
              value={tab}
              onChange={onTabChange}
              options={[
                {
                  key: "work",
                  label: openSuggestionsCount > 0 ? `Work · ${openSuggestionsCount}` : "Work",
                  testID: "inspector-tab-work",
                },
                {
                  key: "duties",
                  label: home.duties.length > 0 ? `Duties · ${home.duties.length}` : "Duties",
                  testID: "inspector-tab-duties",
                },
                {
                  key: "setup",
                  label: "Settings",
                  testID: "inspector-tab-setup",
                },
              ]}
            />
          </View>

          <ScrollView
            style={styles.scroll}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.body}
          >
            {tab === "work" ? (
              <View testID="inspector-work-view" style={styles.sectionStack}>
                {manage.supported ? (
                  <>
                    <BotFixesView
                      embedded
                      fixes={botFixes}
                      appliedCount={appliedFixesCount}
                      now={now}
                      canDrive={manage.canDrive}
                      connected={connected}
                      onDismiss={onDismissFix}
                    />
                    <BotSuggestionsCard
                      botName={bot.name}
                      suggestions={manage.suggestions}
                      suggestionsResult={manage.suggestionsResult}
                      now={now}
                      canDrive={manage.canDrive}
                      connected={connected}
                      mutating={manage.mutating}
                      onStartSuggestion={handleStartSuggestion}
                      onAfterChange={onRefreshHome}
                    />
                    <BotBacklogPanel
                      botName={bot.name}
                      items={items}
                      now={now}
                      canDrive={manage.canDrive}
                      connected={connected}
                      mutating={manage.mutating}
                      onGiveWork={manage.itemGive}
                      onComment={manage.itemComment}
                      onStop={manage.itemStop}
                      onResend={manage.itemResend}
                      onReopen={manage.itemReopen}
                      onAfterChange={onRefreshHome}
                    />
                    <BotHandoffsPanel
                      handoffs={manage.handoffs}
                      botsById={botsById}
                      canDrive={manage.canDrive}
                      connected={connected}
                      mutating={manage.mutating}
                      onHandoffAction={manage.handoffAction}
                    />
                  </>
                ) : (
                  <ReadOnlyWorkFallback botName={bot.name} items={items} now={now} />
                )}
              </View>
            ) : tab === "duties" ? (
              <View testID="inspector-duties-view" style={styles.sectionStack}>
                {manage.supported ? (
                  <BotDutiesPanel
                    botName={bot.name}
                    duties={home.duties}
                    upcoming={manage.upcomingDuties}
                    quietHours={manage.quietHours}
                    canDrive={manage.canDrive}
                    connected={connected}
                    mutating={manage.mutating}
                    onNewDuty={onNewDuty}
                    onEditDuty={onEditDuty}
                    onToggleDuty={manage.dutyToggle}
                    onRunNow={manage.dutyRunNow}
                    onDeleteDuty={manage.dutyDelete}
                    onAfterChange={onRefreshHome}
                  />
                ) : (
                  <ReadOnlyDutiesFallback home={home} hostWordsYour={words.your} />
                )}
              </View>
            ) : (
              <View testID="inspector-setup-view" style={styles.sectionStack}>
                {manage.supported ? (
                  <>
                    <BotSegmentedControl<SetupSection>
                      accessibilityLabel="Settings sections"
                      value={setupSection}
                      onChange={onSetupSectionChange}
                      options={[
                        { key: "settings", label: "General", testID: "setup-section-settings" },
                        { key: "role", label: "Role", testID: "setup-section-role" },
                        { key: "memory", label: "Memory", testID: "setup-section-memory" },
                      ]}
                    />

                    {setupSection === "settings" ? (
                      <View style={styles.sectionStack}>
                        <BotSettingsPanel
                          bot={bot}
                          spend={manage.spend}
                          quietHours={manage.quietHours}
                          chatApps={manage.chatApps}
                          moveTargets={moveTargets}
                          canDrive={manage.canDrive}
                          connected={connected}
                          mutating={manage.mutating || fleet.mutating}
                          onSetQuietHours={manage.setQuietHours}
                          onChatAppUpdate={manage.chatAppUpdate}
                          onUpdateBot={(patch) => fleet.updateBot(bot.id, patch)}
                          onMoveBot={(destination) => fleet.moveBot(bot.id, destination)}
                          onDeleteBot={() => fleet.deleteBot(bot.id)}
                          onDeleted={() => {
                            onClose();
                            onDeleted();
                          }}
                          onAfterChange={() => void Promise.all([onRefreshHome(), manage.refresh()])}
                        />
                      </View>
                    ) : setupSection === "role" ? (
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
                            ("text" in home.role ? home.role.text : "")
                          }
                          editable={
                            manage.canDrive &&
                            connected &&
                            (manage.memory?.role.editable ?? true)
                          }
                          saving={manage.mutating}
                          conflict={manage.roleConflict}
                          saveLabel="Save role"
                          versions={manage.memory?.role.versions}
                          readOnlyNotice={
                            !manage.canDrive ? BOTS_MANAGE_FORBIDDEN_MESSAGE : undefined
                          }
                          onSave={async (text, opts) => {
                            const res = await manage.writeRole(text, opts);
                            if (res.ok) onRefreshHome();
                            return res;
                          }}
                          onReload={async () => {
                            await Promise.all([manage.refresh(), onRefreshHome()]);
                          }}
                          onDismissConflict={manage.clearRoleConflict}
                        />

                        {fleet.brief ? (
                          <BotMarkdownEditor
                            testIDPrefix="brief"
                            title="Shared team brief · Every bot reads"
                            fileLabel="TEAM_BRIEF.md"
                            metaText={`${fleet.brief.lines} lines`}
                            value={fleet.brief.text}
                            editable={fleet.canDrive && connected && !fleet.brief.unreadable}
                            saving={fleet.mutating}
                            conflict={fleet.briefConflict}
                            saveLabel="Save team brief"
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
                          saveLabel="Save memory"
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
                                    {`Loaded at chat start · ${bot.name} remembers lessons learned`}
                                  </Text>
                                </View>
                                <BotToggleSwitch
                                  testID="memory-enabled-toggle"
                                  label={`Enable ${bot.name} memory`}
                                  value={!(manage.memory?.memory.off ?? Boolean(bot.memoryOff))}
                                  disabled={!manage.canDrive || !connected || fleet.mutating}
                                  onValueChange={(next) => {
                                    void fleet
                                      .updateBot(bot.id, { memoryOff: !next })
                                      .then((res) => {
                                        if (res.ok) {
                                          onRefreshHome();
                                          void manage.refresh();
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
                                    {
                                      backgroundColor: palette.raised,
                                      borderBottomColor: palette.border,
                                    },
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
                                            backgroundColor: selected
                                              ? palette.selected
                                              : palette.card,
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
                              Quick add memory note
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
                              <Text style={[styles.error, { color: palette.danger }]}>
                                {memoryError}
                              </Text>
                            ) : null}
                          </Card>
                        ) : null}
                      </View>
                    )}
                  </>
                ) : (
                  <ReadOnlyRoleFallback home={home} hostWordsYour={words.your} />
                )}
              </View>
            )}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function ReadOnlyWorkFallback({
  botName,
  items,
  now,
}: {
  botName: string;
  items: readonly BotItem[];
  now: number;
}) {
  const working = items.filter((item) => item.state === "inProgress" || item.state === "waiting");
  const planned = items.filter((item) => item.state === "planned");

  if (!working.length && !planned.length) {
    return (
      <EmptyState
        title="Nothing open"
        detail={`${botName}'s open work and questions for you show here.`}
      />
    );
  }

  return (
    <>
      {working.length ? (
        <>
          <BotSection>{`In progress · ${working.length}`}</BotSection>
          <Card>
            {working.map((item, index) => (
              <FallbackItemRow key={item.number} item={item} first={index === 0} now={now} />
            ))}
          </Card>
        </>
      ) : null}
      {planned.length ? (
        <>
          <BotSection>{`Planned · ${planned.length}`}</BotSection>
          <Card>
            {planned.map((item, index) => (
              <FallbackItemRow key={item.number} item={item} first={index === 0} now={now} />
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

function FallbackItemRow({
  item,
  first,
  now,
}: {
  item: BotItem;
  first: boolean;
  now: number;
}) {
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

function ReadOnlyDutiesFallback({
  home,
  hostWordsYour,
}: {
  home: BotHome;
  hostWordsYour: string;
}) {
  const { palette } = useTheme();
  if (!home.duties.length) {
    return (
      <EmptyState
        title="No duties"
        detail={`Give ${home.bot.name} duties on ${hostWordsYour}: what wakes it, and when.`}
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
              index > 0 && {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: palette.border,
              },
            ]}
          >
            <View
              style={[
                styles.stateDot,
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
        {`Duties are added and changed on ${hostWordsYour}.`}
      </Text>
    </>
  );
}

function ReadOnlyRoleFallback({
  home,
  hostWordsYour,
}: {
  home: BotHome;
  hostWordsYour: string;
}) {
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
          {`The rest is on ${hostWordsYour}.`}
        </Text>
      ) : null}
      <Text style={[styles.footnote, { color: palette.muted }]}>
        {`The role is edited on ${hostWordsYour}.`}
      </Text>
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  backdrop: { backgroundColor: "#00000080" },
  sheet: {
    height: "88%",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  handleWrap: {
    alignSelf: "center",
    minWidth: 88,
    paddingTop: 10,
    paddingBottom: 4,
    alignItems: "center",
  },
  handle: { width: 40, height: 4, borderRadius: 2, opacity: 0.6 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1, gap: 1 },
  headerTitle: { ...typography.heading, fontWeight: "600" },
  headerSub: { ...typography.support, fontVariant: ["tabular-nums"] },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  tabBarWrap: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
  scroll: { flex: 1 },
  body: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 24 },
  sectionStack: { gap: 14 },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  itemText: { flex: 1, gap: 2 },
  itemTitle: { ...typography.body, fontWeight: "500" },
  itemMeta: { ...typography.support },
  stateDot: { width: 8, height: 8, borderRadius: 4 },
  roleCard: { padding: 14 },
  footnote: { ...typography.support, textAlign: "center" },
  error: { ...typography.body, textAlign: "center" },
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
  memoryToggleTitle: { ...typography.body, fontWeight: "600" },
  memoryToggleSub: { ...typography.support },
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
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  placeChipText: { ...typography.support },
  quickNoteCard: { padding: 14, gap: 8 },
  quickNoteLabel: { ...typography.support, fontWeight: "600" },
  quickNoteRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  quickNoteInput: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
});
