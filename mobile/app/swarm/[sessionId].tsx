import { useCallback, useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronLeft, MoreHorizontal, Pencil, RefreshCw, UserPlus, X } from "lucide-react-native";
import type { ModelInfo } from "@terminalx/portable/agentSettings";
import type { SanitizedSwarmMember } from "@mobile/data/host-api";
import {
  SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE,
  useSwarmBoard,
} from "@mobile/data/use-swarm-runs";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { BAR_TITLE_MAX_SCALE } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import { SwarmOverviewTab } from "@mobile/components/swarm/SwarmOverviewTab";
import { SwarmBoardTab } from "@mobile/components/swarm/SwarmBoardTab";
import { SwarmMembersTab } from "@mobile/components/swarm/SwarmMembersTab";
import { SwarmGraphTab } from "@mobile/components/swarm/SwarmGraphTab";
import { toneColors } from "@mobile/components/swarm/swarm-format";

type SwarmTabKey = "overview" | "board" | "members" | "graph";

export default function SwarmScreen() {
  const params = useLocalSearchParams<{
    sessionId: string;
    swarmId?: string;
    hostId?: string;
    tab?: string;
  }>();
  const router = useRouter();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const initialTab: SwarmTabKey =
    params.tab === "board" || params.tab === "members" || params.tab === "graph"
      ? params.tab
      : "overview";
  const [activeTab, setActiveTab] = useState<SwarmTabKey>(initialTab);
  const [boardFilterQuery, setBoardFilterQuery] = useState<string | undefined>(undefined);
  const [prefillMention, setPrefillMention] = useState<string | null>(null);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const hostId = params.hostId ?? app.activeHost?.id;
  const machineLabel = app.activeHost ? hostDisplayName(app.activeHost) : null;

  const board = useSwarmBoard({
    api: app.api ?? null,
    swarmId: params.swarmId,
    sessionId: params.sessionId,
    enabled: Boolean(app.api && (params.swarmId || params.sessionId)),
  });

  useEffect(() => {
    if (activeTab !== "members" || typeof app.api?.models !== "function") return;
    let active = true;
    void app.api
      .models()
      .then((list) => {
        if (active) setModels(list);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [activeTab, app.api]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await board.refresh();
    } finally {
      setRefreshing(false);
    }
  }, [board]);

  const handleOpenBoard = useCallback((filterQuery?: string) => {
    setBoardFilterQuery(filterQuery ?? "");
    setActiveTab("board");
  }, []);

  const handleMessageWorker = useCallback((workerName: string) => {
    setPrefillMention(workerName);
    setActiveTab("board");
  }, []);

  const handleInspectMember = useCallback(
    (member: SanitizedSwarmMember) => {
      if (member.sessionId) {
        router.push({
          pathname: "/session/[sessionId]",
          params: {
            sessionId: member.sessionId,
            ...(member.tabId ? { tabId: member.tabId } : {}),
            ...(hostId ? { hostId } : {}),
            title: `@${member.name}`,
          },
        });
        return;
      }
      setBoardFilterQuery(member.name);
      setActiveTab("board");
    },
    [router, hostId],
  );

  const handleOpenRename = () => {
    setTitleDraft(board.swarm?.title ?? "");
    setRenameError(null);
    setRenameOpen(true);
  };

  const handleSaveTitle = async () => {
    const clean = titleDraft.trim();
    if (!clean || board.mutating) return;
    setRenameError(null);
    const res = await board.setTitle(clean);
    if (res.ok) {
      setRenameOpen(false);
    } else {
      setRenameError(res.message);
    }
  };

  const swarm = board.swarm;
  const accentTone = toneColors(palette, "accent");
  const visibleMessageCount = board.messages.filter((m) => !m.isControl).length;
  const counts = swarm?.memberCounts;
  const statusSubtitle = counts
    ? [
        `${counts.working} working`,
        counts.waiting + counts.blocked > 0 ? `${counts.waiting + counts.blocked} waiting` : null,
        machineLabel,
      ]
        .filter(Boolean)
        .join(" · ")
    : machineLabel ?? "Live Swarm";

  const refreshControl = (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={() => { void handleRefresh(); }}
      tintColor={palette.accent}
    />
  );

  const tabs: readonly { key: SwarmTabKey; label: string; count?: number }[] = [
    { key: "overview", label: "Overview" },
    { key: "board", label: "Board", count: visibleMessageCount },
    { key: "members", label: "Members", count: board.members.length },
    { key: "graph", label: "Graph" },
  ];

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]} testID="swarm-screen">
      <Stack.Screen options={{ title: swarm?.title || "Swarm", headerShown: false }} />

      {/* Sticky Swarm Header */}
      <View
        style={[
          styles.headerWrap,
          { paddingTop: insets.top + 6, backgroundColor: palette.page },
        ]}
      >
        <View style={styles.headerRow}>
          <GlassIconButton
            label="Back to session"
            size={40}
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />
          <View style={styles.headerTitles}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE}
              style={[styles.headerTitle, { color: palette.ink }]}
            >
              {swarm?.title || "Swarm"}
            </Text>
            <View style={styles.headerSubRow}>
              <View style={[styles.liveDot, { backgroundColor: palette.success }]} />
              <Text style={[styles.liveLabel, { color: palette.success }]}>Live</Text>
              <Text style={[styles.headerSubText, { color: palette.muted }]}>·</Text>
              <Text style={[styles.headerSubText, { color: palette.muted }]} numberOfLines={1}>
                {statusSubtitle}
              </Text>
            </View>
          </View>

          {activeTab === "members" && board.canDrive && board.supported ? (
            <Pressable
              testID="swarm-header-add-worker"
              accessibilityRole="button"
              accessibilityLabel="Add worker"
              onPress={() => setAddSheetOpen(true)}
              style={({ pressed }) => [
                styles.addHeaderBtn,
                { backgroundColor: palette.accent, opacity: pressed ? 0.78 : 1 },
              ]}
            >
              <UserPlus size={15} color={palette.accentInk} strokeWidth={2.2} />
              <Text style={[styles.addHeaderText, { color: palette.accentInk }]}>Add</Text>
            </Pressable>
          ) : board.canDrive && swarm ? (
            <GlassIconButton
              testID="swarm-header-actions"
              label="Rename swarm"
              size={40}
              icon={<MoreHorizontal size={19} color={palette.ink} strokeWidth={2} />}
              onPress={handleOpenRename}
            />
          ) : (
            <GlassIconButton
              testID="swarm-header-refresh"
              label="Refresh swarm"
              size={40}
              icon={<RefreshCw size={17} color={palette.ink} strokeWidth={2} />}
              onPress={() => { void handleRefresh(); }}
            />
          )}
        </View>

        {/* 4-Tab Underline Strip */}
        <View
          accessibilityRole="tablist"
          style={[styles.tabBar, { borderBottomColor: palette.border }]}
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                testID={`swarm-tab-${tab.key}`}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setActiveTab(tab.key)}
                style={styles.tabBtn}
              >
                <View style={styles.tabLabelRow}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.tabLabel,
                      {
                        color: selected ? palette.ink : palette.muted,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {tab.label}
                  </Text>
                  {tab.count !== undefined ? (
                    <View
                      style={[
                        styles.tabBadge,
                        { backgroundColor: selected ? accentTone.bg : palette.raised },
                      ]}
                    >
                      <Text
                        style={[
                          styles.tabBadgeText,
                          { color: selected ? accentTone.fg : palette.muted },
                        ]}
                      >
                        {tab.count}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <View
                  style={[
                    styles.tabUnderline,
                    { backgroundColor: selected ? palette.accent : "transparent" },
                  ]}
                />
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Body */}
      {board.loading && !swarm ? (
        <View style={styles.center}>
          <EmptyState
            busy
            title="Loading live swarm"
            detail="Syncing overview, roster, and board feed from this computer."
          />
        </View>
      ) : !board.supported ? (
        <View style={styles.center} testID="swarm-unsupported-state">
          <EmptyState
            title="Swarm orchestration unavailable"
            detail={SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE}
          />
        </View>
      ) : board.error && !swarm ? (
        <View style={styles.center}>
          <EmptyState title="Could not load swarm" detail={board.error} />
          <Button label="Retry" onPress={() => { void board.refresh(); }} />
        </View>
      ) : !swarm ? (
        <View style={styles.center}>
          <EmptyState
            title="No active swarm"
            detail="Start a /swarm session on this computer to follow work groups, board @mentions, and workers here."
          />
        </View>
      ) : activeTab === "overview" ? (
        <SwarmOverviewTab
          swarm={swarm}
          members={board.members}
          messages={board.messages}
          onOpenBoard={handleOpenBoard}
          onSelectOwner={handleMessageWorker}
          refreshControl={refreshControl}
        />
      ) : activeTab === "board" ? (
        <SwarmBoardTab
          messages={board.messages}
          members={board.members}
          mentionTargets={board.mentionTargets}
          canDrive={board.canDrive}
          mutating={board.mutating}
          hasMore={board.hasMore}
          loadingMore={board.loadingMore}
          initialFilterQuery={boardFilterQuery}
          prefillMention={prefillMention}
          onConsumedPrefill={() => setPrefillMention(null)}
          onLoadMore={board.loadMore}
          onRefreshNewer={board.fetchNewer}
          onPostMessage={board.postMessage}
          refreshControl={refreshControl}
        />
      ) : activeTab === "members" ? (
        <SwarmMembersTab
          members={board.members}
          models={models}
          canDrive={board.canDrive}
          mutating={board.mutating}
          addSheetOpen={addSheetOpen}
          onOpenAddSheet={() => setAddSheetOpen(true)}
          onCloseAddSheet={() => setAddSheetOpen(false)}
          onInspectMember={handleInspectMember}
          onSwitchModel={board.switchModel}
          onAddWorker={board.addWorker}
          onKillWorker={board.killWorker}
          refreshControl={refreshControl}
        />
      ) : (
        <SwarmGraphTab
          swarm={swarm}
          members={board.members}
          messages={board.messages}
          head={board.head}
          onMessageWorker={handleMessageWorker}
          onInspectMember={handleInspectMember}
          refreshControl={refreshControl}
        />
      )}

      {/* Rename Swarm Title Sheet */}
      <Modal
        visible={renameOpen}
        transparent statusBarTranslucent
        animationType="slide"
        onRequestClose={() => setRenameOpen(false)}
      >
        <Pressable
          accessibilityLabel="Close rename sheet"
          style={styles.backdrop}
          onPress={() => setRenameOpen(false)}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
          <View
            testID="swarm-rename-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <View style={styles.sheetTitleRow}>
                <Pencil size={16} color={palette.accent} strokeWidth={2} />
                <Text style={[styles.sheetTitle, { color: palette.ink }]}>Rename Swarm</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setRenameOpen(false)}
                style={[styles.closeCircle, { backgroundColor: palette.raised }]}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>
            <TextInput
              testID="swarm-rename-input"
              accessibilityLabel="Swarm title"
              value={titleDraft}
              onChangeText={setTitleDraft}
              placeholder="Swarm title"
              placeholderTextColor={palette.faint}
              style={[
                styles.input,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />
            {renameError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {renameError}
              </Text>
            ) : null}
            <Button
              testID="swarm-rename-save"
              label={board.mutating ? "Saving…" : "Save Title"}
              disabled={!titleDraft.trim() || board.mutating}
              onPress={() => { void handleSaveTitle(); }}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  headerWrap: {
    flexShrink: 0,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  headerTitles: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  headerSubRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  liveDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  liveLabel: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  headerSubText: {
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  addHeaderBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  addHeaderText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  tabBar: {
    flexDirection: "row",
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabBtn: {
    flex: 1,
    minHeight: 42,
    paddingTop: 6,
    alignItems: "center",
    justifyContent: "space-between",
  },
  tabLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  tabLabel: {
    fontSize: 13.5,
  },
  tabBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  tabBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  tabUnderline: {
    width: "100%",
    height: 2,
    borderRadius: 1,
    marginTop: 8,
  },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 20,
    gap: 12,
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.48)",
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 18,
    paddingTop: 10,
    gap: 12,
  },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sheetTitle: {
    fontSize: 16.5,
    fontWeight: "700",
  },
  closeCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  errorText: {
    fontSize: 12.5,
  },
});
