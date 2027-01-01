import { typography } from "@mobile/ui/typography";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from "react";
import { Alert, FlatList, Image, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { File as ExpoFile } from "expo-file-system";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppWindow, ArrowUp, ArrowUpRight, AudioLines, Bell, BellOff, Check, CornerDownLeft, FileText, Film, GitBranch, Keyboard as KeyboardIcon, ListOrdered, MessageCircleQuestion, MessageSquare, Mic, MoreHorizontal, Pause, Pencil, Play, Plus, RotateCcw, Search, Shield, ShieldAlert, Square, SquareTerminal, StickyNote, TextCursorInput, WifiOff, X, Zap } from "lucide-react-native";
import type { ModelInfo } from "@terminalx/portable/agentSettings";
import { tabEndUnread } from "@terminalx/portable/goesOn";
import { useTabGoesOn } from "@mobile/data/use-goes-on";
import { lateAnswer, type PendingAsk } from "@terminalx/portable/transcript";
import type { AgentEvent } from "@terminalx/portable/events";
import { heldQueueFrom } from "@terminalx/portable/heldQueue";
import { useSyncExternalStore } from "react";
import { answeredInLog, noteAnswered, sendingAnswer, subscribeSending } from "@mobile/data/answered";
import { mergeEvents, type AddTabInput, type AttachmentInput, type ChatNote, type DeviceScope, type HostSnippet, type ShellTerminalTab, type TurnCheckpointSummary, type VoiceVadMode } from "@mobile/data/host-api";
import { useResumableUploader, type ResumableUploadItem } from "@mobile/data/resumable-uploader";
import { draftContent, draftIdFor, readDraftId, type DraftId } from "@mobile/data/draft-id";
import { isSealedLocalEnvelope, openLocalString, sealLocalString } from "@mobile/data/local-crypto";
import { retryHaltedTranscript, TranscriptHaltedError, watchTranscript } from "@mobile/data/transcript-sync";
import { useLateQuestionPutAway } from "@mobile/data/late-questions";
import { useSessionLifecycle } from "@mobile/data/use-session-lifecycle";
import { useIssuePipeline } from "@mobile/data/use-issues-pipeline";
import {
  applyComposerTrigger,
  extractSnippetVariables,
  formatFileMention,
  formatSlashInsertion,
  formatSubagentMention,
  useComposerAutocomplete,
  useHeldQueueController,
  usePromptSnippets,
  type ComposerTrigger,
} from "@mobile/data/use-composer-extras";
import {
  countPromptTurns,
  latestPromptTurnSeq,
  useChatFind,
  useMediaPreviewLoader,
  usePromptMap,
  useSideQuestion,
  useTurnCheckpoints,
  type TranscriptSearchHit,
} from "@mobile/data/use-transcript-tools";
import { useApp } from "@mobile/state/AppProvider";
import { consumeMessageJump, findRowKeyForEventSeq, usePendingMessageJump } from "@mobile/state/message-jump";
import { useHostWords, type HostWords } from "@mobile/state/host-words";
import { connectionWords, useConnectionState, type ConnectionState } from "@mobile/state/connection-view";
import { useMachines } from "@mobile/state/useMachines";
import { hostDisplayName } from "@mobile/store/host-name";
import { canRetry, connectionProblem, isTransportError, mayHaveArrived, problemText, screenMessage } from "@mobile/transport/connection-errors";
import { stopFirstNotice } from "@mobile/transport/refusal";
import { Button, Card, EmptyState, StatusDot } from "@mobile/ui/primitives";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";
import { useKeyboardShown, keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { showChoices } from "@mobile/ui/choices";
import { Glass } from "@mobile/ui/glass";
import { EdgeFade } from "@mobile/ui/EdgeFade";
import { useDictation } from "@mobile/ui/useDictation";
import { useTwoWayVoice } from "@mobile/ui/useTwoWayVoice";
import { useDuplexVoiceTransport } from "@mobile/voice/duplex-transport";
import { useReadAloud } from "@mobile/voice/read-aloud";
import type { MobilePlatformInfo } from "@mobile/voice/twoWayVoice";
import { ReadingAloudBar } from "@mobile/ui/voice/ReadingAloudBar";
import { VoiceModeBar } from "@mobile/ui/voice/VoiceModeBar";
import { clipboardImage, pasteFromMenu } from "@mobile/ui/clipboard-image";
import { resolveImageAttachmentMeta } from "@mobile/ui/image-mime";
import { Waveform } from "@mobile/ui/Waveform";
import { conversationKey, providerName } from "@mobile/data/conversations";
import { agentConversations } from "@mobile/data/session-navigation";
import { rowName, sessionDisplayTitle, visibleSessionTabs } from "@mobile/data/session-list";
import { ChatTabs, NewChatSheet, SessionHeader } from "@mobile/ui/SessionChrome";
import { MenuSheet, type MenuGroup, type MenuItem } from "@mobile/ui/page";
import { hostWorkspaceRpcClient, SessionChangesModal } from "@mobile/components/SessionChangesModal";
import { SessionNotesDrawer } from "@mobile/components/SessionNotesDrawer";
import { BotCheckInLine } from "@mobile/components/bots/BotCheckInLine";
import { FeaturePlanApprovalCard } from "@mobile/components/issues/FeaturePlanApprovalCard";
import { IssuePipelineDrawer } from "@mobile/components/issues/IssuePipelineDrawer";
import { LinkedIssueChip } from "@mobile/components/issues/LinkedIssueChip";
import { PipelineAttentionBanner, selectMobileAttentionPipeline } from "@mobile/components/issues/PipelineAttentionBanner";
import { readBotCheckIn } from "@mobile/data/bot-checkins";
import { readFeaturePlanApproval } from "@mobile/data/plan-approval";
import { SessionSwarmRunPills } from "@mobile/components/swarm/SessionSwarmRunPills";
import { RunActionsSetupSheet } from "@mobile/components/host-admin/RunActionsSetupSheet";
import { PreviewsSnapshotsSheet } from "@mobile/components/stats-previews/PreviewsSnapshotsSheet";
import { SessionNotificationsSheet, useSessionOverride } from "@mobile/ui/notifications/SessionNotifications";
import { LinkedText } from "@mobile/ui/LinkedText";
import { CompactingLine, PermissionCard, QuestionCard, TranscriptRow, TranscriptToolsContext } from "@mobile/ui/transcript";
import { useIncrementalTranscript } from "@mobile/ui/useIncrementalTranscript";
import { SessionControls } from "@mobile/ui/SessionControls";
import { progressPhase, StatusLine, statusLineState } from "@mobile/ui/StatusLine";
import { ProgressLine } from "@mobile/ui/ProgressLine";
import { useChatProgress } from "@mobile/ui/use-chat-progress";
import { offersContinue, openSteps, type Progress } from "@terminalx/portable/progress";
import { CONTINUE_PROMPT } from "@terminalx/portable/recovery";
import { useSessionTeam, type SessionTeam } from "@mobile/data/use-session-team";
import { useMessageQueue } from "@mobile/ui/useMessageQueue";
import { inTranscript, pendingSendRows, usePendingSends, type PendingQueuedSend } from "@mobile/state/pending-sends";
import { conversationItems, queuedRows, type ConversationItem } from "@mobile/ui/conversation-items";
import { TranscriptList } from "@mobile/ui/TranscriptList";
import {
  AddAgentTabSheet,
  RenameTabSheet,
  ReopenTabSheet,
  SessionTabStrip,
  sessionTabTarget,
  TabLongPressMenu,
  type SessionTabTarget,
} from "@mobile/ui/lifecycle/TabLifecycleSheets";
import { MentionPopover } from "@mobile/ui/composer/MentionPopover";
import { AutoPrChip, AutoPrSheet } from "@mobile/ui/composer/AutoPrSheet";
import { ChipStrip } from "@mobile/ui/composer/ChipStrip";
import { useAutoPr } from "@mobile/data/use-auto-pr";
import { SnippetPickerSheet } from "@mobile/ui/composer/SnippetPickerSheet";
import { SnippetVariablesSheet } from "@mobile/ui/composer/SnippetVariablesSheet";
import { HeldQueueTray } from "@mobile/ui/composer/HeldQueueTray";
import { ChatFindBar } from "@mobile/ui/transcript-tools/ChatFindBar";
import { PromptMapSheet } from "@mobile/ui/transcript-tools/PromptMapSheet";
import { SideQuestionSheet } from "@mobile/ui/transcript-tools/SideQuestionSheet";
import { CheckpointActionSheet } from "@mobile/ui/transcript-tools/CheckpointActionSheet";
import { ResetChatDialog } from "@mobile/ui/transcript-tools/ResetChatDialog";
import { ForkSheet } from "@mobile/ui/transcript-tools/ForkSheet";
import { ShellTabMenu } from "@mobile/ui/terminal/ShellTabMenu";
import { TerminalWidthBar } from "@mobile/ui/terminal/TerminalWidthBar";
import { canResizeTerminalTab, useShellTerminals } from "@mobile/terminal/shell-terminals";
import { useTerminalViewportResize, type TerminalSize } from "@mobile/terminal/viewport-resize";
import { evictConversationKey, holdSend, releaseSend, showConversation, takeHeldSend, useConversationState } from "@mobile/state/conversation-state";
import { addPasteImageListener, type PastedImage } from "../../modules/paste-image";
import { MediaPreviewProvider } from "@mobile/ui/transcript-tools/MediaPreviewRow";
import { PromptImageContext } from "@mobile/ui/PromptImages";
import { useHostFeatures } from "@mobile/state/host-features";
import { BotQuestionOver } from "@mobile/ui/BotQuestionSheet";
import { FOREGROUND as TERMINAL_FOREGROUND, type Row as ScreenRow } from "@mobile/terminal/screen";
import { keySequence, type TerminalKey } from "@mobile/terminal/keys";
import { replayTerminalScrollback, ScreenHistory } from "@mobile/terminal/history";
import {
  createTerminalRuntimeSession,
  encodeTerminalBufferedInput,
  encodeTerminalKeyInput,
  encodeTerminalTypedInput,
  type TerminalRuntimeSession,
  type TxTerminalViewHandle,
} from "@mobile/terminal/runtime";
import { getActiveNativeTerminalModule, resolveNativeTerminalSurface } from "@mobile/terminal/NativeTerminalSurface";

/** Inline fallback ceiling used ONLY when talking to an older host without `resumableUploads`. */
const LEGACY_INLINE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENT_COUNT = 8;
const DRAFT_SAVE_DEBOUNCE_MS = 450;

function formatUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const keyOfConversationItem = (item: ConversationItem) => item.key;
const keyOfTerminalRow = (row: ScreenRow) => row.key;
const renderTerminalRow = ({ item }: { item: ScreenRow }) => <TerminalLine row={item} />;

interface MobileAttachment extends AttachmentInput {
  id: string;
  uri: string;
  size: number;
}

/** The one slim line above the conversation (#983): only for a real failure, with the one action that can help. */
interface TranscriptNotice { text: string; action: string; onPress(): void }

export interface SessionDetailViewProps {
  sessionId: string;
  tabId?: string;
  hostId?: string;
  title?: string;
  botId?: string;
  item?: string;
  /** True when rendered inline inside a split-pane detail column on tablet/iPad/foldable. */
  embedded?: boolean;
  /** Hides `SessionHeader` when a parent split container (e.g. `BotDetailView`) already draws its own unified header. */
  hideHeader?: boolean;
  onSelectTab?: (tabId: string) => void;
}

export default function SessionScreen() {
  // `botId` and `item`: a bot's question to show as a sheet over this chat, its home chat (PRO-479).
  const params = useLocalSearchParams<{ sessionId: string; tabId?: string; hostId?: string; title?: string; botId?: string; item?: string }>();
  return (
    <SessionDetailView
      sessionId={params.sessionId}
      tabId={params.tabId}
      hostId={params.hostId}
      title={params.title}
      botId={params.botId}
      item={params.item}
    />
  );
}

export function SessionDetailView({
  sessionId,
  tabId: propTabId,
  hostId: propHostId,
  title: propTitle,
  botId: propBotId,
  item: propItem,
  embedded = false,
  hideHeader = false,
  onSelectTab,
}: SessionDetailViewProps) {
  const words = useHostWords();
  const router = useRouter();
  const app = useApp();
  const { palette } = useTheme();
  const [embeddedTabId, setEmbeddedTabId] = useState<string | undefined>(propTabId);
  useEffect(() => {
    setEmbeddedTabId(propTabId);
  }, [sessionId, propTabId]);
  const summary = app.sessions.find((item) => item.id === sessionId);
  const tabId = (embedded ? embeddedTabId : propTabId) ?? summary?.tabs[0]?.id ?? "";
  const targetHost = propHostId
    ? app.hosts?.find((item) => item.id === propHostId || item.relay?.relayHostId === propHostId)
    : app.activeHost;
  const activeHostId = targetHost?.id ?? propHostId ?? app.activeHost?.id ?? null;
  const activeRelayHostId = targetHost?.relay?.relayHostId ?? null;
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    const target = {
      hostId: activeHostId,
      relayHostId: activeRelayHostId,
      sessionId,
      tabId: tabId || null,
    };
    void import("@mobile/notifications/local")
      .then((mod) => {
        if (active) mod.setActiveNotificationTarget(target);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      void import("@mobile/notifications/local")
        .then((mod) => {
          if (mod.getActiveNotificationTarget() === target) mod.setActiveNotificationTarget(null);
        })
        .catch(() => undefined);
    };
  }, [activeHostId, activeRelayHostId, sessionId, tabId]);
  const [view, setView] = useState<"chat" | "terminal">("chat");
  // An older Mac, or one whose runtime is older than its app (#730), neither
  // sizes its terminal output nor opens a tab's terminal: it gets no Terminal
  // view. One that gains it while this is open offers it then.
  const features = useHostFeatures(app.api, app.activeHost?.id);
  const state = useConnectionState(app);
  // The machine it runs on, by the name it has on this phone (#987).
  const machineName = useMachines().paired.find((machine) => machine.active)?.name;
  const terminalOffered = features?.terminal === 1;
  const terminal = terminalOffered && view === "terminal";
  const linked = app.connectionStage === "connected";
  // Another chat in this branch, through the Mac's "continue in a new tab", where it takes that.
  // Offered by what the Mac offers, not by the connection: while it is down they stay, dimmed (#983).
  const canAdd = features?.sessionControls === 1;
  const canClose = features?.closeTab === 1;
  const hasSessionLifecycle = features?.sessionLifecycle === 1 && typeof app.api?.hasSessionLifecycle === "function";
  const hasComposerExtras = features?.composerExtras === 1 && typeof app.api?.hasComposerExtras === "function";
  const hasTranscriptTools = features?.transcriptTools === 1 && typeof app.api?.hasTranscriptTools === "function";
  const hasShellTerminals = features?.shellTerminals === 1 && typeof app.api?.hasShellTerminals === "function";
  const hasIssuesPipeline = features?.issuesPipeline === 1 && typeof app.api?.hasIssuesPipeline === "function";
  const hasSwarmOrchestration = features?.swarmOrchestration === 1 && typeof app.api?.hasSwarmOrchestration === "function";
  const team = useSessionTeam(app.api, sessionId, linked && hasSwarmOrchestration);
  const hasArtifacts = features?.artifacts === 1 && typeof app.api?.hasArtifacts === "function";
  const hasHostAdmin = features?.hostAdmin === 1 && typeof app.api?.hasHostAdmin === "function";
  const hasPreviewsSnapshots = features?.previewsSnapshots === 1 && typeof app.api?.hasPreviewsSnapshots === "function";
  const hasVoiceDuplex =
    features?.voiceDuplex === 1
    && typeof app.api?.hasVoiceDuplex === "function"
    && typeof app.api?.voiceStart === "function"
    && typeof app.api?.voiceStop === "function"
    && typeof app.api?.voiceInterrupt === "function"
    && typeof app.api?.voiceSendAudioChunk === "function"
    && typeof app.api?.voiceStatus === "function";
  // Whether this Mac takes an answer to an agent's question from a phone (#979): null until it has said.
  const answersQuestions = features ? features.questions === 1 : null;
  const [adding, setAdding] = useState(false);
  const [addingAgentTab, setAddingAgentTab] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [tabMenuTarget, setTabMenuTarget] = useState<SessionTabTarget | null>(null);
  const [renamingTab, setRenamingTab] = useState<SessionTabTarget | null>(null);
  const [lifecycleModels, setLifecycleModels] = useState<ModelInfo[]>([]);
  const [activeShellTabId, setActiveShellTabId] = useState<string | null>(null);
  const [shellMenuTabId, setShellMenuTabId] = useState<string | null>(null);
  const [notifying, setNotifying] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const chatTools = useRef<ChatTools | null>(null);
  const [menuFor, setMenuFor] = useState<ChatTools | null>(null);
  const [runActionsOpen, setRunActionsOpen] = useState(false);
  const [previewsOpen, setPreviewsOpen] = useState(false);
  const [pipelineDrawerOpen, setPipelineDrawerOpen] = useState(false);
  const [deviceScope, setDeviceScope] = useState<DeviceScope | null>(null);
  const override = useSessionOverride(app.activeHost?.id ?? "", sessionId);
  const pendingJump = usePendingMessageJump(sessionId);

  useEffect(() => {
    if (!linked || typeof app.api?.deviceScope !== "function") {
      if (!linked) setDeviceScope(null);
      return;
    }
    let active = true;
    const loadScope = () => {
      void app.api.deviceScope().then((scope) => {
        if (active) setDeviceScope(scope);
      }).catch(() => {
        if (active) setDeviceScope(null);
      });
    };
    loadScope();
    const detach = typeof app.api.onFeaturesChanged === "function" ? app.api.onFeaturesChanged(loadScope) : undefined;
    return () => { active = false; detach?.(); };
  }, [app.api, linked, app.activeHost?.id]);

  const canDrive = deviceScope === "driver";
  const lifecycle = useSessionLifecycle(hasSessionLifecycle ? app.api : null, {
    deviceScope,
    onChanged: () => { void app.refreshSessions?.(); },
  });
  const shellTerminals = useShellTerminals(hasShellTerminals ? app.api : null, sessionId, {
    deviceScope,
    autoLoad: linked && hasShellTerminals,
  });
  const issuePipeline = useIssuePipeline(hasIssuesPipeline ? app.api : null, {
    sessionId,
    deviceScope,
    enabled: linked && hasIssuesPipeline,
  });

  useEffect(() => {
    if (!addingAgentTab || typeof app.api?.models !== "function") return;
    let active = true;
    void app.api.models().then((list) => {
      if (active) setLifecycleModels(list);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [addingAgentTab, app.api]);

  // Keep active shell tab valid when shells are killed or session switches.
  useEffect(() => {
    if (activeShellTabId && !shellTerminals.tabs.some((t) => t.tabId === activeShellTabId)) {
      setActiveShellTabId(null);
    }
  }, [activeShellTabId, shellTerminals.tabs]);

  const workspaceClient = useMemo(
    () => (typeof app.connection?.request === "function"
      ? hostWorkspaceRpcClient(app.connection, { sessionId, scope: deviceScope })
      : null),
    [app.connection, sessionId, deviceScope],
  );
  const readTransport = useCallback(
    () => (typeof app.api?.transport === "function" ? app.api.transport() : null),
    [app.api],
  );

  const conversation = summary && tabId ? agentConversations(summary).find((item) => item.id === tabId) : undefined;
  const label = conversation?.label ?? propTitle ?? "Session";
  const resolvedHostId = app.activeHost?.id ?? propHostId ?? "";

  const select = useCallback((next: string) => {
    setActiveShellTabId(null);
    if (embedded) {
      setEmbeddedTabId(next);
      onSelectTab?.(next);
    } else {
      router.setParams({ sessionId, tabId: next, hostId: resolvedHostId, title: label });
    }
  }, [embedded, label, onSelectTab, resolvedHostId, router, sessionId]);

  // Honor cross-screen "Go to message" jumps by switching to Chat mode and the target tab first.
  useEffect(() => {
    if (!pendingJump || !app.activeHost || !tabId || (propHostId && propHostId !== app.activeHost.id)) return;
    if (activeShellTabId !== null) setActiveShellTabId(null);
    if (view !== "chat") setView("chat");
    if (pendingJump.tabId && pendingJump.tabId !== tabId) {
      select(pendingJump.tabId);
    }
  }, [activeShellTabId, app.activeHost, pendingJump, propHostId, select, tabId, view]);

  if (!app.activeHost || !tabId || (propHostId && propHostId !== app.activeHost.id)) return <View style={[styles.center, { backgroundColor: palette.page }]}><EmptyState title="Session unavailable" detail={`Reconnect to ${words.your} and open this session again.`} /></View>;
  const key = conversationKey(app.activeHost.id, sessionId, tabId);
  const available = !summary || !!conversation;
  // Always display the session's title (matching desktop and the mobile session list)
  // rather than substituting the git branch name; show any non-placeholder branch in the subtitle.
  const named = summary ? sessionDisplayTitle(summary, label) : label;
  const headerBranch = summary ? (() => {
    const resolved = rowName(summary, named);
    return resolved.branched ? resolved.name : null;
  })() : null;
  const hostId = app.activeHost.id;
  const machine = hostDisplayName(app.activeHost);
  // Closing stops that chat's agent, as on the Mac; its history stays there. The neighbour opens in its place.
  const close = (closing: string) => {
    const tabs = summary?.tabs ?? [];
    const at = tabs.findIndex((tab) => tab.id === closing);
    const next = tabs[at + 1] ?? tabs[at - 1];
    const name = tabs[at]?.title?.trim() || "this chat";
    Alert.alert(`Close ${name}?`, `Its agent stops. The conversation stays on ${words.your}.`, [{ text: "Cancel", style: "cancel" }, { text: "Close", style: "destructive", onPress: () => void app.api.closeTab(sessionId, closing).then(async (result) => {
      if (!result.done) return Alert.alert("Could not close the chat", result.message);
      if (next) select(next.id);
      await app.refreshSessions();
    }).catch((cause: unknown) => Alert.alert("Could not close the chat", screenMessage(cause, `Couldn’t reach ${machine}. Try again once it is connected.`))) }]);
  };

  const activeShellTab: ShellTerminalTab | null = activeShellTabId
    ? shellTerminals.tabs.find((t) => t.tabId === activeShellTabId) ?? null
    : null;
  const shellMenuTab: ShellTerminalTab | null = shellMenuTabId
    ? shellTerminals.tabs.find((t) => t.tabId === shellMenuTabId) ?? null
    : null;

  const handleSpawnShell = async () => {
    const res = await shellTerminals.spawn();
    if (res.done) {
      setActiveShellTabId(res.tab.tabId);
    }
  };

  const handleRenameTabSave = async (targetTabId: string, nextTitle: string | null) => {
    const res = await lifecycle.renameTab(sessionId, targetTabId, nextTitle);
    if (res.done) {
      setRenamingTab(null);
      return true;
    }
    return false;
  };

  const handleReopenTab = async (closedTabId: string) => {
    const res = await lifecycle.reopenTab(sessionId, closedTabId);
    if (res.done) {
      setReopenOpen(false);
      select(res.tab.id);
    }
  };

  const handleAddAgentTab = async (input: AddTabInput) => {
    const res = await lifecycle.addTab(sessionId, input);
    if (res.done) {
      setAddingAgentTab(false);
      select(res.tab.id);
    }
  };

  const handleShellRename = async (shellId: string, nextTitle: string) => {
    const res = await shellTerminals.rename(shellId, nextTitle);
    if (res.done) {
      setShellMenuTabId(null);
      return true;
    }
    return false;
  };

  const handleShellKill = async (shellId: string) => {
    const res = await shellTerminals.kill(shellId);
    if (res.done) {
      setShellMenuTabId(null);
      if (activeShellTabId === shellId) setActiveShellTabId(null);
      return true;
    }
    return false;
  };

  const useEnhancedStrip = hasSessionLifecycle || hasShellTerminals;
  // One chat and no terminal is no choice to show: the strip is there once there is something to switch between.
  const showEnhancedStrip = Boolean(summary && (visibleSessionTabs(summary, tabId).length > 1 || shellTerminals.tabs.length > 0));
  const addTab = lifecycle.canMutate ? () => { lifecycle.clearError(); setAddingAgentTab(true); } : canAdd ? () => setAdding(true) : undefined;
  const closedTabCount = summary?.closedTabs?.length ?? 0;
  const openTabTarget = summary ? sessionTabTarget(summary, tabId) : null;
  const icon = (Mark: typeof Search): MenuItem["icon"] => (color) => <Mark size={19} color={color} strokeWidth={1.8} />;
  // What the open chat offers is known to its pane: it is asked as the menu opens.
  const openMenu = () => {
    const current = chatTools.current;
    setMenuFor(current ? { ...current, turnCount: current.turnCount } : NO_CHAT_TOOLS);
  };
  const chatOpen = !activeShellTab && !terminal ? menuFor : null;
  const menuGroups: MenuGroup[] = [
    {
      id: "chat",
      title: "This chat",
      items: [
        chatOpen?.find && { id: "find", label: "Find in chat", icon: icon(Search), onPress: chatOpen.find },
        chatOpen?.turns && { id: "turns", label: "Jump to a turn", value: chatOpen.turnCount ? String(chatOpen.turnCount) : undefined, icon: icon(ListOrdered), onPress: chatOpen.turns },
        chatOpen?.side && { id: "side", label: "Ask a side question", detail: "Answered apart from the chat. The agent does not see it.", icon: icon(MessageCircleQuestion), onPress: chatOpen.side },
        chatOpen?.fork && { id: "fork", label: "Fork conversation", disabled: !linked, icon: icon(GitBranch), onPress: chatOpen.fork },
        lifecycle.canMutate && openTabTarget && !activeShellTab && { id: "rename-tab", label: "Rename tab", disabled: !linked, icon: icon(Pencil), onPress: () => { lifecycle.clearError(); setRenamingTab(openTabTarget); } },
        chatOpen?.reset && { id: "reset", label: "Reset chat", destructive: true, disabled: !linked, icon: icon(RotateCcw), onPress: chatOpen.reset },
      ],
    },
    {
      id: "session",
      title: "This session",
      items: [
        hasArtifacts && { id: "artifacts", label: "Artifacts", icon: icon(FileText), onPress: () => router.push({ pathname: "/artifacts/[sessionId]", params: { sessionId, hostId, tabId, title: named } }) },
        hasPreviewsSnapshots && { id: "previews", label: "Previews and snapshots", icon: icon(AppWindow), onPress: () => setPreviewsOpen(true) },
        hasHostAdmin && { id: "actions", label: "Run actions and setup", icon: icon(Play), onPress: () => setRunActionsOpen(true) },
        !activeShellTab && terminalOffered && { id: "terminal", label: terminal ? "Chat" : "Terminal", detail: terminal ? undefined : "This agent's own terminal", icon: icon(terminal ? MessageSquare : SquareTerminal), onPress: () => setView(terminal ? "chat" : "terminal") },
        { id: "notifications", label: "Notifications for this session", value: override === "mute" ? "Muted" : undefined, icon: icon(override === "mute" ? BellOff : Bell), onPress: () => setNotifying(true) },
      ],
    },
    {
      id: "add",
      title: "Add",
      items: [
        addTab && { id: "add-tab", label: "New chat in this branch", disabled: !linked, icon: icon(Plus), onPress: addTab },
        shellTerminals.canManage && { id: "add-shell", label: "New shell terminal", disabled: !linked, icon: icon(SquareTerminal), onPress: () => { void handleSpawnShell(); } },
        lifecycle.canMutate && closedTabCount > 0 && { id: "reopen", label: "Reopen closed tab", value: String(closedTabCount), disabled: !linked, icon: icon(RotateCcw), onPress: () => { lifecycle.clearError(); setReopenOpen(true); } },
      ],
    },
  ];
  const currentTabHarness = summary?.tabs.find((t) => t.id === tabId)?.harness ?? "claude";

  return <View style={[styles.page, { backgroundColor: palette.page }]}>
    {embedded ? null : <Stack.Screen options={{ title: label, headerShown: false }} />}
    {!embedded && propBotId && propItem && Number.isSafeInteger(Number(propItem)) ? <BotQuestionOver botId={propBotId} number={Number(propItem)} onClose={() => router.setParams({ botId: undefined, item: undefined })} /> : null}
    {hideHeader ? null : <SessionHeader title={named} subtitle={[summary && summary.kind !== "quick" ? summary.project : null, headerBranch, machineName ?? hostDisplayName(app.activeHost)].filter(Boolean).join(" · ")} connection={state} onBack={() => router.back()} view={!activeShellTab && terminal ? "terminal" : undefined} onView={setView} onChanges={() => setChangesOpen(true)} onMenu={openMenu} />}
    <MenuSheet testID="session-menu-sheet" visible={menuFor !== null} title={named} groups={menuGroups} onClose={() => setMenuFor(null)} />
    {hasSwarmOrchestration ? (
      <SessionSwarmRunPills
        team={team}
        enabled={linked && hasSwarmOrchestration}
        onOpenSwarm={(swarmId) => {
          router.push({
            pathname: "/swarm/[sessionId]",
            params: { sessionId, swarmId, hostId },
          });
        }}
        onOpenRun={(runId) => {
          router.push({
            pathname: "/run/[runId]",
            params: { runId, sessionId, hostId },
          });
        }}
      />
    ) : null}
    {hasIssuesPipeline && (summary?.issueRef || issuePipeline.pipeline) ? (
      <>
        <LinkedIssueChip
          issueRef={summary?.issueRef}
          pipeline={issuePipeline.pipeline}
          onPress={() => {
            issuePipeline.clearError();
            setPipelineDrawerOpen(true);
          }}
        />
        <IssuePipelineDrawer
          visible={pipelineDrawerOpen}
          pipeline={issuePipeline.pipeline}
          settings={issuePipeline.settings}
          sessionId={sessionId}
          tabId={tabId}
          issueRef={summary?.issueRef}
          canMutate={issuePipeline.canMutate}
          loading={issuePipeline.loading}
          busy={issuePipeline.busy}
          error={issuePipeline.error}
          onClose={() => setPipelineDrawerOpen(false)}
          onStart={issuePipeline.start}
          onPause={issuePipeline.pause}
          onResume={issuePipeline.resume}
          onCancel={issuePipeline.cancel}
          onConfigure={issuePipeline.configure}
          onJumpToSession={(ref) => {
            router.push({
              pathname: "/session/[sessionId]",
              params: { sessionId: ref.sessionId, tabId: ref.tabId, hostId },
            });
          }}
          onOpenIssue={(issue) => {
            router.push({
              pathname: "/issues/[issueId]",
              params: { issueId: issue.id, provider: issue.provider, sessionId },
            });
          }}
        />
      </>
    ) : null}
    {hideHeader ? (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        testID="embedded-session-tools"
        style={{
          flexGrow: 0,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: palette.border,
          backgroundColor: palette.page,
        }}
        contentContainerStyle={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 5,
        }}
      >
        {terminalOffered ? (
          <>
            <Pressable
              testID="embedded-mode-chat"
              accessibilityRole="tab"
              accessibilityState={{ selected: !terminal }}
              onPress={() => {
                setActiveShellTabId(null);
                setView("chat");
              }}
              hitSlop={6}
              style={[styles.embeddedPick, { backgroundColor: !terminal ? palette.selected : palette.raised }]}
            >
              <Text style={[styles.embeddedText, { color: !terminal ? palette.ink : palette.muted }]}>Chat</Text>
            </Pressable>
            <Pressable
              testID="embedded-mode-terminal"
              accessibilityRole="tab"
              accessibilityState={{ selected: terminal }}
              onPress={() => {
                setActiveShellTabId(null);
                setView("terminal");
              }}
              hitSlop={6}
              style={[styles.embeddedPick, { backgroundColor: terminal ? palette.selected : palette.raised }]}
            >
              <Text style={[styles.embeddedText, { color: terminal ? palette.ink : palette.muted }]}>Terminal</Text>
            </Pressable>
          </>
        ) : null}
        {workspaceClient ? (
          <Pressable
            testID="embedded-open-changes"
            accessibilityRole="button"
            accessibilityLabel="Changes and files"
            onPress={() => setChangesOpen(true)}
            hitSlop={6}
            style={({ pressed }) => [styles.embeddedPick, { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
          >
            <Text style={[styles.embeddedText, { color: palette.ink }]}>Changes</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="embedded-session-menu"
          accessibilityRole="button"
          accessibilityLabel="Session menu"
          hitSlop={8}
          onPress={openMenu}
          style={({ pressed }) => [styles.embeddedMenu, { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
        >
          <MoreHorizontal size={16} color={palette.ink} strokeWidth={1.9} />
        </Pressable>
      </ScrollView>
    ) : null}
    <SessionChangesModal
      visible={changesOpen}
      title={named}
      client={workspaceClient}
      worktree={summary?.worktree}
      deviceScope={deviceScope}
      canDrive={canDrive}
      transport={readTransport}
      hostApi={app.api}
      sessionId={sessionId}
      activeTabId={tabId}
      onClose={() => setChangesOpen(false)}
    />
    {hasHostAdmin ? (
      <RunActionsSetupSheet
        visible={runActionsOpen}
        hostApi={app.api}
        sessionId={sessionId}
        deviceScope={deviceScope}
        sessionTitle={named}
        onSendToAgent={tabId && canDrive ? async (prompt) => {
          await app.api?.sendSession(tabId, prompt);
        } : undefined}
        onClose={() => setRunActionsOpen(false)}
      />
    ) : null}
    {hasPreviewsSnapshots ? (
      <PreviewsSnapshotsSheet
        visible={previewsOpen}
        hostApi={app.api}
        sessionId={sessionId}
        sessionTitle={named}
        hostName={machineName ?? hostDisplayName(app.activeHost)}
        onClose={() => setPreviewsOpen(false)}
      />
    ) : null}
    {/* Named by the session's own title, matching the header and notifications. */}
    <SessionNotificationsSheet visible={notifying} hostId={hostId} sessionId={sessionId} name={named} onClose={() => setNotifying(false)} />
    {useEnhancedStrip ? (
      showEnhancedStrip && summary ? (
        <SessionTabStrip
          key={JSON.stringify([hostId, sessionId])}
          session={summary}
          selectedTabId={tabId}
          activeShellTabId={activeShellTabId}
          shellTabs={shellTerminals.tabs}
          onSelectTab={select}
          onSelectShellTab={(shellId) => setActiveShellTabId(shellId)}
          onLongPressTab={(target) => { lifecycle.clearError(); setTabMenuTarget(target); }}
          onLongPressShellTab={(shell) => { shellTerminals.clearError(); setShellMenuTabId(shell.tabId); }}
          onAddTab={addTab}
          onCloseTab={canClose ? close : undefined}
          canMutateLifecycle={lifecycle.canMutate}
          actionsDisabled={!linked}
        />
      ) : null
    ) : (
      summary && summary.tabs.length > 1 ? <ChatTabs key={JSON.stringify([hostId, sessionId])} session={summary} selectedTabId={tabId} onSelect={select} onAdd={canAdd ? () => setAdding(true) : undefined} onClose={canClose ? close : undefined} actionsDisabled={!linked} /> : null
    )}
    <NewChatSheet visible={adding} sessionId={sessionId} tabId={tabId} onClose={() => setAdding(false)} onStarted={(next) => { setAdding(false); select(next); }} />
    {hasSessionLifecycle ? (
      <>
        <TabLongPressMenu
          target={tabMenuTarget}
          closedCount={summary?.closedTabs?.length ?? 0}
          canClose={Boolean(canClose && (summary?.tabs.length ?? 0) > 1)}
          canMutate={lifecycle.canMutate}
          onClose={() => setTabMenuTarget(null)}
          onRename={() => { if (tabMenuTarget) setRenamingTab(tabMenuTarget); }}
          onReopenClosed={() => setReopenOpen(true)}
          onCloseTab={() => { if (tabMenuTarget) close(tabMenuTarget.id); }}
        />
        <RenameTabSheet
          target={renamingTab}
          busy={lifecycle.busy}
          error={lifecycle.error}
          onClose={() => setRenamingTab(null)}
          onSave={handleRenameTabSave}
        />
        <ReopenTabSheet
          visible={reopenOpen}
          closedTabs={summary?.closedTabs ?? []}
          busy={lifecycle.busy}
          error={lifecycle.error}
          onClose={() => setReopenOpen(false)}
          onReopen={handleReopenTab}
        />
        <AddAgentTabSheet
          visible={addingAgentTab}
          models={lifecycleModels}
          defaultHarness={currentTabHarness}
          busy={lifecycle.busy}
          error={lifecycle.error}
          onClose={() => setAddingAgentTab(false)}
          onAdd={handleAddAgentTab}
          onOpenNewChatWithPrompt={canAdd ? () => setAdding(true) : undefined}
        />
      </>
    ) : null}
    {hasShellTerminals ? (
      <ShellTabMenu
        tab={shellMenuTab}
        canManage={shellTerminals.canManage}
        busy={shellTerminals.busy}
        error={shellTerminals.error}
        onClose={() => setShellMenuTabId(null)}
        onRename={handleShellRename}
        onKill={handleShellKill}
      />
    ) : null}
    {!available && !activeShellTab ? <Text style={{ color: palette.warning, paddingHorizontal: 16 }}>This conversation is no longer available on {words.the}.</Text> : null}
    {!activeShellTab && !terminal ? (() => {
      const attentionPipeline = selectMobileAttentionPipeline(summary?.pipeline, issuePipeline.pipeline);
      const planApproval = readFeaturePlanApproval({
        pipeline: attentionPipeline ?? issuePipeline.pipeline,
      });
      const targetPipelineId = planApproval?.pipelineId ?? issuePipeline.pipeline?.id;
      const sessionCheckIn = !embedded ? readBotCheckIn(summary?.checkIn) : null;
      return (
        <>
          {planApproval ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 8 }}>
              <FeaturePlanApprovalCard
                plan={planApproval}
                canDrive={issuePipeline.canMutate}
                busy={issuePipeline.busy}
                onApprovePlan={
                  targetPipelineId
                    ? async () => {
                        const res = await issuePipeline.approvePlan(targetPipelineId);
                        return res.ok ? { ok: true } : { ok: false, message: res.message };
                      }
                    : undefined
                }
                onAskForChanges={
                  targetPipelineId
                    ? async (feedback) => {
                        const res = await issuePipeline.requestPlanChanges(feedback, targetPipelineId);
                        return res.ok ? { ok: true } : { ok: false, message: res.message };
                      }
                    : undefined
                }
              />
            </View>
          ) : (
            <PipelineAttentionBanner
              pipeline={attentionPipeline}
              scopeKey={sessionId}
              authorWorking={Boolean(
                issuePipeline.pipeline?.author?.sessionId === sessionId
                && summary?.tabs.find((t) => t.id === issuePipeline.pipeline!.author.tabId)?.status === "in_progress",
              )}
              onOpenDetails={hasIssuesPipeline && (summary?.issueRef || issuePipeline.pipeline || summary?.pipeline) ? () => {
                issuePipeline.clearError();
                void issuePipeline.refresh();
                setPipelineDrawerOpen(true);
              } : undefined}
            />
          )}
          {sessionCheckIn ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
              <BotCheckInLine
                checkIn={sessionCheckIn}
                canDrive={canDrive}
                connected={linked}
                onCheckNow={
                  summary?.bot && typeof app.api?.botsCheckInNow === "function"
                    ? async () => {
                        const res = await app.api.botsCheckInNow({
                          id: summary.bot!.id,
                          ...(sessionCheckIn.id ? { checkInId: sessionCheckIn.id } : {}),
                          sessionId,
                        });
                        return res.ok ? { ok: true } : { ok: false, message: res.message };
                      }
                    : undefined
                }
                onCancel={
                  summary?.bot && typeof app.api?.botsCheckInCancel === "function"
                    ? async () => {
                        const res = await app.api.botsCheckInCancel({
                          id: summary.bot!.id,
                          ...(sessionCheckIn.id ? { checkInId: sessionCheckIn.id } : {}),
                          sessionId,
                        });
                        return res.ok ? { ok: true } : { ok: false, message: res.message };
                      }
                    : undefined
                }
              />
            </View>
          ) : null}
        </>
      );
    })() : null}
    {activeShellTab ? (
      <TerminalPane
        key={`shell:${hostId}:${sessionId}:${activeShellTab.tabId}`}
        hostId={hostId}
        sessionId={sessionId}
        tabId={activeShellTab.tabId}
        connected={linked}
        state={state}
        isStandaloneShell
        shellTab={activeShellTab}
        hasShellTerminals={hasShellTerminals}
        deviceScope={deviceScope}
        onResizePty={async (cols, rows, opts) => {
          await shellTerminals.resize(activeShellTab.tabId, cols, rows, opts);
        }}
      />
    ) : !terminal ? (
      <ChatPane
        key={key}
        hostId={app.activeHost.id}
        sessionId={sessionId}
        tabId={tabId}
        sessionTitle={named}
        available={available}
        connected={available && linked}
        state={state}
        machine={machine}
        epoch={app.connectionEpoch ?? 0}
        answersQuestions={answersQuestions}
        canDrive={canDrive}
        deviceScope={deviceScope}
        hasComposerExtras={hasComposerExtras}
        hasTranscriptTools={hasTranscriptTools}
        hasArtifacts={hasArtifacts}
        hasSwarmOrchestration={hasSwarmOrchestration}
        hasVoiceDuplex={hasVoiceDuplex}
        team={team}
        onSelectTab={select}
        tools={chatTools}
      />
    ) : (
      <TerminalPane
        key={key}
        hostId={app.activeHost.id}
        sessionId={sessionId}
        tabId={tabId}
        connected={available && linked}
        state={state}
        hasShellTerminals={hasShellTerminals}
        deviceScope={deviceScope}
        onResizePty={hasShellTerminals ? async (cols, rows, opts) => {
          await shellTerminals.resize(tabId, cols, rows, opts);
        } : undefined}
      />
    )}
  </View>;
}


/** A round button in the composer, on a quiet disc as the best chat apps draw theirs. */
/** A bare icon in the composer's row, as the boards draw it, with a full-size place to tap. */
function IconButton({ label, icon, disabled, onPress }: { label: string; icon: React.ReactNode; disabled?: boolean; onPress(): void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }} disabled={disabled} hitSlop={8} onPress={onPress} style={({ pressed }) => [styles.icon, { opacity: disabled ? 0.4 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] }]}>{icon}</Pressable>;
}


/**
 * The composer's model, effort and permission mark are small words and an
 * 18 pt icon, as 22.03 draws them; each is tapped through a 44 pt place.
 * The strip they scroll in reaches past the 32 pt row (`ChipStrip`) so a
 * ScrollView, which clips touches to its frame, does not cut those places
 * short. Side by side, the places split the gaps between them instead of
 * overlapping: model and effort share their 5 pt gap, effort and the mark
 * their 12 pt one, and the mark takes the room to its right, which is the
 * 12 pt gap where Auto PR follows it.
 */
const CHIP_SLOP = {
  model: { top: 13, bottom: 13, left: 8, right: 2 },
  effort: { top: 13, bottom: 13, left: 3, right: 10 },
  mode: { top: 13, bottom: 13, left: 2, right: 24 },
  modeBesideAutoPr: { top: 13, bottom: 13, left: 2, right: 12 },
};

/** What a question's card says on a phone paired with a computer that takes no answer from it (#979). */
const answerThere = (words: HostWords) => `Answer this question from ${words.your}.`;

function findRowKeyForSearchHit(items: readonly ConversationItem[], hit: TranscriptSearchHit | null, promptSeqs: readonly number[]): string | null {
  if (!hit) return null;
  if (hit.kind === "prompt") {
    const exact = `prompt:${hit.seq}:0`;
    if (items.some((item) => item.key === exact)) return exact;
  }
  const needle = hit.text.slice(hit.from, hit.to).trim().toLowerCase();
  if (needle) {
    for (const item of items) {
      if (item.kind !== "turn") continue;
      if (item.row.kind === "prompt" && item.row.text.toLowerCase().includes(needle)) return item.key;
      if (item.row.kind === "markdown" && "raw" in item.row.token && typeof item.row.token.raw === "string" && item.row.token.raw.toLowerCase().includes(needle)) return item.key;
      if (item.row.kind === "work" && "text" in item.row.item && typeof item.row.item.text === "string" && item.row.item.text.toLowerCase().includes(needle)) return item.key;
    }
  }
  const turnSeq = promptSeqs[hit.turnIndex];
  if (turnSeq !== undefined) {
    const fallback = `prompt:${turnSeq}:0`;
    if (items.some((item) => item.key === fallback)) return fallback;
  }
  return null;
}

/** What an open chat offers the session's menu; null where the computer does not offer it. */
interface ChatTools {
  find: (() => void) | null;
  turns: (() => void) | null;
  turnCount: number;
  side: (() => void) | null;
  fork: (() => void) | null;
  reset: (() => void) | null;
}
const NO_CHAT_TOOLS: ChatTools = { find: null, turns: null, turnCount: 0, side: null, fork: null, reset: null };

const MAX_JUMP_BACKFILL_PAGES = 15;
const MESSAGE_JUMP_HIGHLIGHT_MS = 3200;

function ChatPane({ hostId, sessionId, tabId, sessionTitle, available, connected, state, machine, epoch, answersQuestions, canDrive, deviceScope, hasComposerExtras, hasTranscriptTools, hasArtifacts, hasSwarmOrchestration, hasVoiceDuplex, team, onSelectTab, tools }: {
  hostId: string;
  sessionId: string;
  tabId: string;
  sessionTitle: string;
  available: boolean;
  connected: boolean;
  state: ConnectionState;
  machine: string;
  epoch: number;
  answersQuestions: boolean | null;
  canDrive: boolean;
  deviceScope: DeviceScope | null;
  hasComposerExtras: boolean;
  hasTranscriptTools: boolean;
  hasArtifacts: boolean;
  hasSwarmOrchestration: boolean;
  hasVoiceDuplex: boolean;
  team: SessionTeam;
  onSelectTab?: (next: string) => void;
  /** Where the session's menu finds what this chat offers. */
  tools?: RefObject<ChatTools | null>;
}) {
  const app = useApp();
  const words = useHostWords();
  const router = useRouter();
  const { palette } = useTheme();
  const stateKey = conversationKey(hostId, sessionId, tabId);
  const [events, setEvents] = useConversationState<AgentEvent[]>(`${stateKey}:events`, []);
  const [notes, setNotes] = useConversationState<ChatNote[]>(`${stateKey}:notes`, []);
  const [hasMore, setHasMore] = useConversationState(`${stateKey}:hasMore`, false);
  const [before, setBefore] = useConversationState<number | undefined>(`${stateKey}:before`, undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ cause: unknown } | null>(null);
  const [retry, setRetry] = useState(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState<string | null>(null);
  const earlierRequest = useRef<object | null>(null);
  const [sending, setSending] = useState(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const [notesDrawerOpen, setNotesDrawerOpen] = useState(false);
  const [promotingNoteId, setPromotingNoteId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [answeringPermission, setAnsweringPermission] = useConversationState<string | null>(`${stateKey}:answeringPermission`, null);
  const [permissionErrors, setPermissionErrors] = useConversationState<Record<string, string>>(`${stateKey}:permissionErrors`, {});
  // In flight as a ref too: a second tap lands before the first one's render.
  const answeringAsk = useRef(false);
  const currentTab = app.sessions.find((item) => item.id === sessionId)?.tabs.find((tab) => tab.id === tabId);
  const tabStatus = currentTab?.status;
  // A turn that failed ends too, though its warning keeps the chat waiting.
  const tabEnded = !!currentTab && tabEndUnread(currentTab);
  const tabMarkedUnread = currentTab?.markedUnread;
  const lastMarkedRef = useRef<{ identity: string; ended: boolean } | null>(null);
  useEffect(() => {
    if (!connected) {
      lastMarkedRef.current = null;
      return;
    }
    const identity = `${sessionId}/${tabId}`;
    const entered = lastMarkedRef.current?.identity !== identity;
    const justEnded = tabEnded && !lastMarkedRef.current?.ended;
    lastMarkedRef.current = { identity, ended: tabEnded };
    if (entered || (justEnded && !tabMarkedUnread)) {
      void app.api.markRead(sessionId, tabId).catch(() => {});
    }
  }, [app.api, connected, sessionId, tabId, tabEnded, tabMarkedUnread]);
  // Evict heavy transcript events from in-memory map on unmount; disk transcript-cache reloads them fast.
  useEffect(() => () => { evictConversationKey(`${stateKey}:events`); }, [stateKey]);
  // Whether this connection's watcher read the Mac's history to its end: only then is a compaction shown as running (#644).
  const [caughtUp, setCaughtUp] = useState(false);
  const continuous = connected && caughtUp;
  const transcript = useIncrementalTranscript(events, connected, continuous);

  useEffect(() => {
    const started = performance.now();
    let receivedPage = false;
    // A new watcher (another connection, or none) has caught up with nothing yet.
    setCaughtUp(false);
    setLoading(true);
    setLoadingEarlier(false);
    setEarlierError(null);
    // While disconnected the subtitle says so instead (`transcriptNotice`).
    setLoadError(null);
    const stop = watchTranscript(app.api, hostId, sessionId, tabId, connected, (cache, replace, source) => {
      setEvents((existing) => replace ? cache.events : source === "cache" ? mergeEvents(cache.events, existing) : mergeEvents(existing, cache.events));
      if (source === "page") {
        // Only an authoritative page establishes the backward cursor. Live
        // events and cache eviction must not move it past unrequested history.
        if (!receivedPage || replace) {
          setBefore(cache.events[0]?.seq);
          setHasMore(cache.hasEarlier);
          earlierRequest.current = null;
          setLoadingEarlier(false);
          setEarlierError(null);
        }
        if (!receivedPage) app.connection.note("info", "Transcript first page", `${Math.round(performance.now() - started)} ms`);
        receivedPage = true;
        setLoadError(null);
        setLoading(false);
      } else if (!connected) {
        setLoading(false);
      }
    }, (cause) => {
      setLoading(false);
      setLoadError({ cause });
      app.connection.reportError("Transcript sync failed", cause);
    }, setCaughtUp);
    return () => { stop(); earlierRequest.current = null; };
  }, [app.api, app.connection, connected, epoch, hostId, sessionId, tabId, retry, setEvents, setHasMore, setBefore]);

  // Clear stale load errors and retry automatically when the phone returns online.
  const wasOnlineRef = useRef(app.online);
  useEffect(() => {
    const wasOnline = wasOnlineRef.current;
    wasOnlineRef.current = app.online;
    if (!wasOnline && app.online) {
      setLoadError(null);
      setEarlierError(null);
      if (connected) setRetry((n) => n + 1);
    }
  }, [app.online, connected]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let dirty = false;
    const refresh = async () => {
      if (!active || !connected) return;
      dirty = true;
      if (running) return;
      running = true;
      try {
        while (dirty && active) {
          dirty = false;
          const notes = await app.api.listNotes(sessionId);
          if (active) setNotes(notes);
        }
      } catch (cause) { app.connection.reportError("Notes refresh failed", cause); }
      finally { running = false; }
    };
    void refresh();
    const detach = app.connection.onEvent((message) => {
      if (message.method !== "chat.changed") return;
      const worktreeId = (message.params as { worktreeId?: string } | null)?.worktreeId;
      if (worktreeId && worktreeId !== sessionId) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 150);
    });
    return () => { active = false; clearTimeout(timer); detach(); };
  }, [app.api, app.connection, connected, epoch, sessionId, setNotes]);

  const loadEarlier = async () => {
    if (before === undefined || !connected || loading || earlierRequest.current) return;
    const request = {};
    earlierRequest.current = request;
    setLoadingEarlier(true);
    setEarlierError(null);
    try {
      const page = await app.api.tail(sessionId, tabId, before);
      if (earlierRequest.current !== request) return;
      setEvents((existing) => mergeEvents(existing, page.events));
      setHasMore(page.hasMore);
      setBefore(page.events[0]?.seq);
    } catch (error) {
      if (earlierRequest.current === request) setEarlierError(screenMessage(error, "Could not load earlier turns. Try again."));
    } finally {
      if (earlierRequest.current === request) {
        earlierRequest.current = null;
        setLoadingEarlier(false);
      }
    }
  };

  // A prompt's images live on the Mac: it hands each over, where it can (`promptImages`).
  const features = useHostFeatures(app.api, hostId);
  const imagesServed = features?.promptImages === 1;
  const imageSource = useMemo(() => imagesServed ? { scope: `${hostId}:${sessionId}`, load: (url: string) => app.api.promptImage(sessionId, tabId, url) } : null, [app.api, hostId, imagesServed, sessionId, tabId]);

  const harness = currentTab?.harness;

  // Opening a conversation shows it, not the keyboard: one still up from the
  // screen before (a new session's first message) goes, and the composer
  // takes focus only when tapped.
  useEffect(() => { Keyboard.dismiss(); }, []);

  const history = useMemo(() => conversationItems(transcript.turns, notes, tabId), [notes, tabId, transcript.turns]);
  const queue = useMessageQueue(sessionId, tabId, events, connected && features?.messageQueue === 1, epoch);
  const resendQueued = useCallback(
    (entry: PendingQueuedSend) =>
      entry.uploadedRefs?.length
        ? app.api.sendSession(tabId, entry.text, entry.inputs, entry.id, features?.autoPr === 1, entry.uploadedRefs)
        : app.api.sendSession(tabId, entry.text, entry.inputs, entry.id, ...(features?.autoPr === 1 ? [true] : [])),
    [app.api, features?.autoPr, tabId],
  );
  const { pendingSends, recordQueued, clearPending } = usePendingSends({
    stateKey,
    connected: continuous,
    epoch,
    events,
    serverQueue: queue,
    resend: resendQueued,
    delivered: useCallback((entry: PendingQueuedSend) => inTranscript(app.api, sessionId, tabId, entry), [app.api, sessionId, tabId]),
  });
  const items = useMemo(() => {
    const extra = queuedRows(queue, transcript.pendingAsks.length > 0).concat(connected && !caughtUp ? [] : pendingSendRows(pendingSends, queue, connected));
    return extra.length ? history.concat(extra) : history;
  }, [history, queue, pendingSends, connected, caughtUp, transcript.pendingAsks.length]);
  const goesOn = useTabGoesOn(app.sessions, sessionId, tabId);
  const said = useMemo(() => statusLineState({ transcript, events, tabStatus, goesOn }), [events, goesOn, tabStatus, transcript]);
  const branch = app.sessions.find((item) => item.id === sessionId)?.rowStatus;
  const progress = useChatProgress({ transcript, tabId, phase: progressPhase(said), branch, team });
  const unfinished = said?.kind === "done" && !progress?.scope && !progress?.earlier && openSteps(progress).length > 0;
  // The agent ended its turn with steps of its own still open: a person may ask it to go on. The message is named after
  // that turn, so a second tap after a lost reply is the same message and reaches the agent once.
  const endedAt = transcript.turns.findLast((turn) => turn.completed)?.completed?.ts;
  const continueId = said?.kind === "done" && endedAt && canDrive && available && connected && !queue.length && !pendingSends.length && offersContinue(progress, transcript)
    ? `continue-${tabId}-${Date.parse(endedAt)}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 128) : null;
  const status = useMemo(() => unfinished && said?.kind === "done" ? { ...said, open: true } : said, [said, unfinished]);

  // PRO-631 Transcript Tools (ChatFind, Prompt map, Side question, Checkpoints/Reset/Fork, Media Preview).
  const [promptMapOpen, setPromptMapOpen] = useState(false);
  const chatFind = useChatFind(events);
  const checkpoints = useTurnCheckpoints(hasTranscriptTools ? app.api : null, sessionId, tabId, {
    deviceScope,
    autoLoad: connected && hasTranscriptTools,
    onTranscriptMutated: () => { setRetry((v) => v + 1); },
  });
  const promptMap = usePromptMap(events, {
    isRunning: status?.kind === "working",
    hasPendingAsk: transcript.pendingAsks.length > 0,
    checkpoints: checkpoints.checkpoints,
    open: promptMapOpen || chatFind.open,
  });
  const sideQuestion = useSideQuestion(hasTranscriptTools ? app.api : null, sessionId, tabId, {
    events,
    deviceScope,
  });
  const mediaLoader = useMediaPreviewLoader(hasTranscriptTools ? app.api : null, sessionId);

  const [sideQuestionOpen, setSideQuestionOpen] = useState(false);
  const [activeCheckpoint, setActiveCheckpoint] = useState<TurnCheckpointSummary | null>(null);
  const [resetTargetSeq, setResetTargetSeq] = useState<{ open: boolean; seq: number | null }>({ open: false, seq: null });
  const [forkTargetSeq, setForkTargetSeq] = useState<{ open: boolean; seq: number | null }>({ open: false, seq: null });
  const [scrollTarget, setScrollTarget] = useState<{ key: string; nonce: number } | null>(null);
  const [highlightedRowKey, setHighlightedRowKey] = useState<string | null>(null);
  const [jumpBackfillDoneNonce, setJumpBackfillDoneNonce] = useState<number | null>(null);
  const scrollNonceRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpBackfillNonceRef = useRef<number | null>(null);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const beforeRef = useRef(before);
  beforeRef.current = before;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const pendingJump = usePendingMessageJump(sessionId);

  useEffect(() => () => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  // Backfill earlier transcript pages for a "Go to message" jump without depending on
  // `events` or `before`, so page 1 updating state never cancels subsequent page fetches.
  useEffect(() => {
    if (!pendingJump) return;
    if (pendingJump.tabId && pendingJump.tabId !== tabId) return;
    if (loading) return;

    const earliestSeq = eventsRef.current[0]?.seq;
    const needsBackfill =
      earliestSeq !== undefined &&
      pendingJump.seq < earliestSeq &&
      hasMoreRef.current &&
      connected &&
      beforeRef.current !== undefined;

    if (!needsBackfill) return;
    if (jumpBackfillNonceRef.current === pendingJump.nonce) return;

    const activeNonce = pendingJump.nonce;
    const targetSeq = pendingJump.seq;
    jumpBackfillNonceRef.current = activeNonce;
    let cancelled = false;

    void (async () => {
      let cursor: number | undefined = beforeRef.current;
      let more: boolean = hasMoreRef.current;
      let oldest = earliestSeq;
      try {
        for (let pageIndex = 0; pageIndex < MAX_JUMP_BACKFILL_PAGES; pageIndex += 1) {
          if (cancelled || cursor === undefined || !more || oldest <= targetSeq) break;
          try {
            const page = await app.api.tail(sessionId, tabId, cursor);
            if (cancelled) return;
            setEvents((existing) => mergeEvents(existing, page.events));
            more = page.hasMore;
            setHasMore(more);
            const nextCursor = page.events[0]?.seq;
            setBefore(nextCursor);
            if (nextCursor === undefined || nextCursor >= oldest) break;
            oldest = nextCursor;
            cursor = nextCursor;
          } catch {
            break;
          }
        }
      } finally {
        if (jumpBackfillNonceRef.current === activeNonce) {
          jumpBackfillNonceRef.current = null;
        }
        if (!cancelled) {
          setJumpBackfillDoneNonce(activeNonce);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (jumpBackfillNonceRef.current === activeNonce) {
        jumpBackfillNonceRef.current = null;
      }
    };
  }, [
    app.api,
    connected,
    loading,
    pendingJump?.nonce,
    pendingJump?.seq,
    pendingJump?.tabId,
    sessionId,
    setBefore,
    setEvents,
    setHasMore,
    tabId,
  ]);

  // Once the target message is loaded (or backfill finishes), scroll directly to it
  // and highlight it smoothly for ~3.2s.
  useEffect(() => {
    if (!pendingJump) return;
    if (pendingJump.tabId && pendingJump.tabId !== tabId) return;
    if (loading) return;

    const earliestSeq = events[0]?.seq;
    const stillNeedsBackfill =
      earliestSeq !== undefined &&
      pendingJump.seq < earliestSeq &&
      hasMore &&
      connected &&
      before !== undefined &&
      jumpBackfillDoneNonce !== pendingJump.nonce;
    if (stillNeedsBackfill) return;

    const targetRowKey = findRowKeyForEventSeq(items, transcript.turns, pendingJump.seq);
    if (targetRowKey) {
      setScrollTarget({ key: targetRowKey, nonce: ++scrollNonceRef.current });
      setHighlightedRowKey(targetRowKey);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedRowKey((current) => (current === targetRowKey ? null : current));
      }, MESSAGE_JUMP_HIGHLIGHT_MS);
    }
    consumeMessageJump(sessionId, pendingJump.nonce);
  }, [
    before,
    connected,
    events,
    hasMore,
    items,
    jumpBackfillDoneNonce,
    loading,
    pendingJump,
    sessionId,
    tabId,
    transcript.turns,
  ]);

  const handleOpenArtifact = useCallback(
    (ref: { slug: string; title?: string; version?: number }) => {
      router.push({
        pathname: "/artifacts/[sessionId]",
        params: {
          sessionId,
          hostId,
          tabId,
          title: sessionTitle,
          slug: ref.slug,
        },
      });
    },
    [hostId, router, sessionId, sessionTitle, tabId],
  );

  const promptSeqs = useMemo(() => promptMap.entries.map((e) => e.seq), [promptMap.entries]);
  const activeHitRowKey = useMemo(
    () => (hasTranscriptTools && chatFind.open ? findRowKeyForSearchHit(items, chatFind.activeHit, promptSeqs) : null),
    [hasTranscriptTools, chatFind.open, chatFind.activeHit, items, promptSeqs],
  );

  useEffect(() => {
    if (!activeHitRowKey) return;
    setScrollTarget({ key: activeHitRowKey, nonce: ++scrollNonceRef.current });
  }, [activeHitRowKey, chatFind.activeIndex]);

  const transcriptToolsValue = useMemo(
    () =>
      hasTranscriptTools || hasArtifacts || highlightedRowKey
        ? {
            ...(hasTranscriptTools
              ? {
                  highlightQuery: chatFind.open ? chatFind.query : undefined,
                  activeHitRowKey,
                  checkpointsBySeq: checkpoints.checkpointsBySeq,
                  onOpenCheckpoint: (cp: TurnCheckpointSummary) => {
                    checkpoints.clearError();
                    setActiveCheckpoint(cp);
                  },
                  mediaLoader,
                }
              : {}),
            ...(hasArtifacts ? { onOpenArtifact: handleOpenArtifact } : {}),
            highlightedRowKey,
          }
        : null,
    [
      hasTranscriptTools,
      hasArtifacts,
      chatFind.open,
      chatFind.query,
      activeHitRowKey,
      checkpoints.checkpointsBySeq,
      checkpoints.clearError,
      mediaLoader,
      handleOpenArtifact,
      highlightedRowKey,
    ],
  );

  const addNote = useCallback((note: ChatNote) => {
    setNotes((current) => [...current.filter((item) => item.id !== note.id), note].sort((left, right) => left.createdAt - right.createdAt));
  }, [setNotes]);

  const agentLabel = harness ? providerName(harness) : "Agent";

  // PRO-642: Per-message Read Aloud (TTS) controller with host synthesis + on-device fallback.
  // Pass `app.api` on initial mount because `useReadAloud` creates its controller once; `play()` itself checks `api.hasVoiceDuplex()`.
  const readAloudApi = useMemo(
    () => (typeof app.api?.hasVoiceDuplex === "function" && typeof app.api?.voiceTtsSynthesize === "function" ? app.api : null),
    [app.api],
  );
  const readAloud = useReadAloud({ api: readAloudApi });
  const { activeMessageId: readAloudMessageId, isPlaying: readAloudPlaying, isPaused: readAloudPaused, play: playReadAloud, togglePause: toggleReadAloudPause } = readAloud;
  const handleReadAloud = useCallback((itemId: string, text: string) => {
    if (readAloudMessageId === itemId && (readAloudPlaying || readAloudPaused)) {
      void toggleReadAloudPause();
      return;
    }
    void playReadAloud(itemId, text);
  }, [playReadAloud, readAloudMessageId, readAloudPaused, readAloudPlaying, toggleReadAloudPause]);

  const promoteNote = useCallback(async (note: ChatNote) => {
    if (!canDrive || !connected || promotingNoteId !== null || typeof app.api?.promoteNotes !== "function") return;
    setPromotingNoteId(note.id);
    setPromoteError(null);
    try {
      const result = await app.api.promoteNotes(sessionId, tabId, [note.id]);
      if (!result.sent) {
        setPromoteError(result.message);
        return;
      }
      const refreshed = await app.api.listNotes(sessionId).catch(() => null);
      if (refreshed) {
        setNotes(refreshed);
      } else {
        setNotes((current) =>
          current.map((item) =>
            item.id === note.id
              ? { ...item, promotedTo: [...(item.promotedTo ?? []), { tabId, seq: 0 }] }
              : item,
          ),
        );
      }
    } catch (cause) {
      setPromoteError(screenMessage(cause, "Could not promote note to agent."));
    } finally {
      setPromotingNoteId(null);
    }
  }, [app.api, canDrive, connected, promotingNoteId, sessionId, setNotes, tabId]);

  const postDrawerNote = useCallback(async (body: string): Promise<boolean> => {
    if (!connected || typeof app.api?.postNote !== "function") return false;
    setPromoteError(null);
    try {
      const posted = await app.api.postNote(sessionId, body);
      if (!posted.sent) {
        setPromoteError(posted.message);
        return false;
      }
      addNote(posted.note);
      return true;
    } catch (cause) {
      setPromoteError(screenMessage(cause, "Could not post note."));
      return false;
    }
  }, [addNote, app.api, connected, sessionId]);

  const renderItem = useCallback(
    ({ item }: { item: ConversationItem }) => {
      if (item.kind === "turn" && item.unsentId) {
        const unsent = item.unsentId;
        return <View>
          <TranscriptRow row={item.row} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Remove this unsent message"
            accessibilityHint="Deletes this unsent message from this phone"
            hitSlop={12}
            onPress={() => void clearPending(unsent)}
            style={({ pressed }) => [styles.removeUnsent, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.removeUnsentText, { color: palette.link }]}>Remove</Text>
          </Pressable>
        </View>;
      }
      return item.kind === "turn" ? (
        <TranscriptRow row={item.row} />
      ) : item.kind === "swarm" ? (
        hasSwarmOrchestration ? <Pressable accessibilityRole="link" hitSlop={8}
          onPress={() => router.push({ pathname: "/swarm/[sessionId]", params: { sessionId, swarmId: item.swarmId, hostId } })}>
          <Text style={{ color: palette.accent }}>Open the team</Text>
        </Pressable> : null
      ) : (
        <NoteCard
          note={item.note}
          first={item.first}
          canDrive={canDrive}
          connected={connected}
          promoting={promotingNoteId === item.note.id}
          onPromote={() => void promoteNote(item.note)}
        />
      );
    },
    [clearPending, canDrive, connected, promoteNote, promotingNoteId, hasSwarmOrchestration, hostId, sessionId, router, palette.accent, palette.link],
  );

  const openTab = useCallback((next: string) => {
    if (onSelectTab) {
      onSelectTab(next);
      return;
    }
    router.setParams({ tabId: next, hostId });
  }, [hostId, onSelectTab, router]);

  // One answer at a time, to a permission request or a question: the card it
  // was for goes when the Mac's decision event arrives, and a refusal (the
  // Mac or another device answered first) is said on that card.
  const sharedBusy = useSyncExternalStore(subscribeSending, () => transcript.pendingAsks.some(({ requestId }) =>
    sendingAnswer({ hostId, sessionId, tabId, requestId })));
  const answerAsk = async (ask: PendingAsk, send: () => Promise<{ answered: true } | { answered: false; message: string }>, failed: string) => {
    if (!connected || answeringAsk.current) return;
    answeringAsk.current = true;
    setAnsweringPermission(ask.requestId);
    setPermissionErrors((current) => { const next = { ...current }; delete next[ask.requestId]; return next; });
    try {
      const answeredKey = { hostId, sessionId, tabId, requestId: ask.requestId };
      // Clear any remembered entry from an earlier turn/restart whose seq is older than this ask.
      answeredInLog(answeredKey, ask.seq);
      const result = await send();
      if (result.answered) noteAnswered(answeredKey, ask.seq);
      else setPermissionErrors((current) => ({ ...current, [ask.requestId]: result.message }));
    } catch (error) {
      setPermissionErrors((current) => ({ ...current, [ask.requestId]: screenMessage(error, failed) }));
    } finally {
      answeringAsk.current = false;
      setAnsweringPermission(null);
    }
  };
  const respondPermission = (ask: PendingAsk, optionId: string) => answerAsk(ask, () => app.api.respondPermission(sessionId, tabId, ask.requestId, optionId), "The host could not answer this request.");
  const answerQuestions = (ask: PendingAsk, answers: Record<string, string>) => answerAsk(ask, () => app.api.answerQuestions(sessionId, tabId, ask.requestId, answers), "The answer could not be sent.");

  // The agent stopped waiting for this one: an answer goes as a message, and Skip only puts the card away.
  const lateKey = (ask: PendingAsk) => `${stateKey}:${ask.requestId}`;
  const [putAway, setPutAway] = useLateQuestionPutAway(transcript.lateQuestion ? lateKey(transcript.lateQuestion) : null);
  const lateQuestion = canDrive && !transcript.pendingAsks.length && putAway === false ? transcript.lateQuestion : undefined;
  const answerLate = (ask: PendingAsk, answers: Record<string, string>) => {
    if (!Object.keys(answers).length) return setPutAway(lateKey(ask));
    return answerAsk(ask, async () => {
      // Named after the question, so a second press after a lost reply is the same message.
      // An id takes letters, digits, "-" and "_" only, and a request's can have more in it.
      const sent = await app.api.sendSession(tabId, lateAnswer(answers), [], `answer-${ask.requestId.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 128));
      if (!sent.sent) return { answered: false, message: sent.message };
      setPutAway(lateKey(ask));
      return { answered: true };
    }, "The answer could not be sent.");
  };

  const retryTranscript = () => {
    // One more read, even of a page that halted after breaking the connection.
    retryHaltedTranscript(hostId, sessionId, tabId);
    if (connected) setRetry((value) => value + 1);
    // Not connected: try now rather than after the delay. The connection, once made, reads the transcript.
    else if (app.retryConnection) app.retryConnection();
    else app.connection.retryNow();
  };
  const reconnect = () => app.retryConnection ? app.retryConnection() : app.connection.retryNow();
  const notice = transcriptNotice({ state, connected, available, loadError, saved: events.length > 0, machine, retry: retryTranscript, reconnect });
  const noticeLine = notice ? <Card style={styles.noticeLine}>
    <WifiOff size={18} color={palette.warning} />
    <Text accessibilityLiveRegion="polite" style={[styles.noticeText, { color: palette.ink }]}>{notice.text}</Text>
    <Button label={notice.action} kind="secondary" disabled={sending} onPress={notice.onPress} style={styles.noticeAction} />
  </Card> : null;
  const transcriptHeader = loading ? null : <>
    {earlierError ? <EmptyState title="Could not load earlier turns" detail={earlierError} /> : null}
    {hasMore ? <Button
      label={loadingEarlier ? "Loading earlier…" : earlierError ? "Retry loading earlier" : "Load earlier"}
      kind="secondary"
      disabled={!connected || loadingEarlier || !!loadError}
      onPress={() => void loadEarlier()}
    /> : null}
  </>;
  // The subtitle shows the one spinner; an empty conversation only says what it is waiting for.
  const emptyTranscript = !connected
    ? loading ? undefined : <EmptyState title="No saved messages" detail={`This conversation shows once the phone connects to ${words.your}.`} />
    // A failed read is said by the line above; "no transcript" would not be true.
    : loadError ? undefined
    : loading ? <EmptyState title="Loading transcript" detail={`Reading the latest turns from ${machine}.`} />
      : hasMore ? <EmptyState title="Earlier turns available" detail="Load earlier to see the context for these updates." />
        : <EmptyState title="Nothing here yet" detail="Say what to do below, and the agent starts on it." />;

  // The bar is drawn in this screen, so the view starts where the screen does: no offset.
  // The view makes room for the keyboard with padding, which a floating composer ignores: the inner view is what shrinks, and the composer floats at its foot.
  const canFork = hasTranscriptTools && checkpoints.canMutate;
  const openChatFind = chatFind.setOpen;
  useImperativeHandle(tools, () => ({
    find: hasTranscriptTools ? () => openChatFind(true) : null,
    turns: hasTranscriptTools ? () => setPromptMapOpen(true) : null,
    get turnCount() { return countPromptTurns(eventsRef.current); },
    side: hasTranscriptTools ? () => setSideQuestionOpen(true) : null,
    fork: canFork ? () => setForkTargetSeq({ open: true, seq: null }) : null,
    reset: canFork ? () => setResetTargetSeq({ open: true, seq: latestPromptTurnSeq(eventsRef.current) }) : null,
  }), [canFork, hasTranscriptTools, openChatFind]);

  return <PromptImageContext.Provider value={imageSource}><MediaPreviewProvider key={`${hostId}:${sessionId}`} loader={mediaLoader}><TranscriptToolsContext.Provider value={transcriptToolsValue}><KeyboardAvoidingView style={styles.flex} behavior={keyboardAvoidingBehavior()}><View style={styles.flex}>{noticeLine}{hasTranscriptTools ? <ChatFindBar controller={chatFind} /> : null}{notes.length > 0 ? <View style={[styles.notesStrip, { borderBottomColor: palette.border }]}><Pressable accessibilityRole="button" accessibilityLabel="Open session notes" onPress={() => { setPromoteError(null); setNotesDrawerOpen(true); }} style={[styles.notesPill, { backgroundColor: palette.card, borderColor: palette.border }]}><StickyNote size={14} color={palette.accent} /><Text style={[styles.notesPillText, { color: palette.ink }]}>Session notes ({notes.length})</Text></Pressable>{promoteError && !notesDrawerOpen ? <Text accessibilityRole="alert" numberOfLines={1} style={[styles.notesInlineError, { color: palette.danger }]}>{promoteError}</Text> : null}</View> : null}<TranscriptList inset={composerHeight} scrollTarget={scrollTarget} data={items} keyExtractor={keyOfConversationItem} contentContainerStyle={styles.transcriptRows} earlier={transcriptHeader} ListEmptyComponent={emptyTranscript} renderItem={renderItem} onReadAloud={readAloud.canReadAloud ? handleReadAloud : undefined} readingItemId={readAloud.activeMessageId} readingPaused={readAloud.isPaused} latest={<>{transcript.compacting ? <CompactingLine /> : null}{transcript.pendingAsks.map((ask) => ask.kind === "questions"
  // Until the Mac has said what it takes, nothing can be sent; one that takes no answer shows the question to be answered there.
  ? <QuestionCard key={ask.requestId} ask={ask} stateKey={stateKey} connected={connected} answering={sharedBusy || answeringPermission !== null || (connected && answersQuestions === null)} readOnly={answersQuestions === false ? answerThere(words) : null} error={permissionErrors[ask.requestId]} onAnswer={(answers) => void answerQuestions(ask, answers)} />
  : <PermissionCard key={ask.requestId} ask={ask} connected={connected} answering={sharedBusy || answeringPermission !== null} error={permissionErrors[ask.requestId]} onRespond={(optionId) => void respondPermission(ask, optionId)} />)}{lateQuestion
  ? <QuestionCard key={lateQuestion.requestId} ask={lateQuestion} stateKey={stateKey} connected={connected} answering={answeringPermission !== null} note="The agent went on without an answer. You can still give one: it is sent as a message." error={permissionErrors[lateQuestion.requestId]} onAnswer={(answers) => void answerLate(lateQuestion, answers)} />
  : null}</>} /><SessionNotesDrawer visible={notesDrawerOpen} notes={notes} tabId={tabId} agentLabel={agentLabel} canDrive={canDrive} connected={connected} promotingNoteId={promotingNoteId} promoteError={promoteError} onPromote={(note) => void promoteNote(note)} onPostNote={postDrawerNote} onClose={() => setNotesDrawerOpen(false)} />{hasTranscriptTools ? (
    <>
      <PromptMapSheet
        visible={promptMapOpen}
        entries={promptMap.entries}
        searchHits={chatFind.open ? chatFind.hits : []}
        onClose={() => setPromptMapOpen(false)}
        onSelectTurn={(entry) => {
          setScrollTarget({ key: `prompt:${entry.seq}:0`, nonce: ++scrollNonceRef.current });
        }}
      />
      <SideQuestionSheet
        visible={sideQuestionOpen}
        controller={sideQuestion}
        onClose={() => setSideQuestionOpen(false)}
      />
      <CheckpointActionSheet
        checkpoint={activeCheckpoint}
        controller={checkpoints}
        onClose={() => setActiveCheckpoint(null)}
        onOpenReset={(seq) => setResetTargetSeq({ open: true, seq })}
        onOpenFork={(seq) => setForkTargetSeq({ open: true, seq })}
      />
      <ResetChatDialog
        visible={resetTargetSeq.open}
        endSeq={resetTargetSeq.seq}
        controller={checkpoints}
        onClose={() => setResetTargetSeq({ open: false, seq: null })}
      />
      <ForkSheet
        visible={forkTargetSeq.open}
        atSeq={forkTargetSeq.seq}
        controller={checkpoints}
        onClose={() => setForkTargetSeq({ open: false, seq: null })}
        onForked={(res) => {
          void app.refreshSessions?.();
          if (res.into === "session" && res.sessionId !== sessionId) {
            router.push({ pathname: "/session/[sessionId]", params: { sessionId: res.sessionId, tabId: res.tabId, hostId, title: res.title } });
          } else {
            openTab(res.tabId);
          }
        }}
      />
    </>
  ) : null}<ChatComposer
    hostId={hostId}
    sessionId={sessionId}
    tabId={tabId}
    stateKey={stateKey}
    available={available}
    connected={connected}
    state={state}
    harness={harness}
    status={status}
    events={events}
    asks={transcript.pendingAsks.length}
    composerHeight={composerHeight}
    canDrive={canDrive}
    deviceScope={deviceScope}
    hasComposerExtras={hasComposerExtras}
    hasVoiceDuplex={hasVoiceDuplex}
    agentLabel={agentLabel}
    readAloud={readAloud}
    progress={progress}
    continueId={continueId}
    onQueuedSend={recordQueued}
    onHeightChange={setComposerHeight}
    onNotePosted={addNote}
    onOpenTab={openTab}
    onSendingChange={setSending}
  /></View></KeyboardAvoidingView></TranscriptToolsContext.Provider></MediaPreviewProvider></PromptImageContext.Provider>;
}

/**
 * Isolated composer input state so typing, dictation, and attachments never
 * re-render `ChatPane` or `TranscriptList`. Draft writes to `AsyncStorage`
 * are debounced and flushed on unmount.
 */
const ChatComposer = memo(function ChatComposer({ hostId, sessionId, tabId, stateKey, available, connected, state, harness, status, events, asks, composerHeight, canDrive, deviceScope, hasComposerExtras, hasVoiceDuplex, agentLabel, readAloud, progress, continueId, onQueuedSend, onHeightChange, onNotePosted, onOpenTab, onSendingChange }: {
  hostId: string;
  sessionId: string;
  tabId: string;
  stateKey: string;
  available: boolean;
  connected: boolean;
  state: ConnectionState;
  harness: string | undefined;
  status: ReturnType<typeof statusLineState>;
  events: AgentEvent[];
  asks: number;
  composerHeight: number;
  canDrive: boolean;
  deviceScope: DeviceScope | null;
  hasComposerExtras: boolean;
  hasVoiceDuplex: boolean;
  agentLabel: string;
  readAloud: ReturnType<typeof useReadAloud>;
  progress: Progress | null;
  /** The id "Continue" is sent under; `null` where it is not offered. */
  continueId: string | null;
  onQueuedSend(entry: PendingQueuedSend): Promise<void>;
  onHeightChange(height: number): void;
  onNotePosted(note: ChatNote): void;
  onOpenTab(tabId: string): void;
  onSendingChange(sending: boolean): void;
}) {
  const app = useApp();
  // Cut off and about to go on, it has no turn to interrupt: only ending the session takes that away.
  const goesOn = useTabGoesOn(app.sessions, sessionId, tabId);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const composerBottomInset = Math.max(insets.bottom, tabBarInset);
  const isViewer = deviceScope === "viewer";
  const hostFeatures = useHostFeatures(app.api, hostId);
  const offersAutoPr = hostFeatures?.autoPr === 1;
  const hasResumableUploads =
    hostFeatures?.resumableUploads === 1 &&
    typeof app.api?.attachmentUploadInit === "function" &&
    typeof app.api?.attachmentUploadChunk === "function" &&
    typeof app.api?.attachmentUploadFinish === "function" &&
    typeof app.api?.attachmentUploadCancel === "function";
  const autoPr = useAutoPr(app.api, sessionId, connected && offersAutoPr, String(!!status));
  const [autoPrOpen, setAutoPrOpen] = useState(false);
  const [draft, setDraft] = useConversationState(`${stateKey}:draft`, "");
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [pendingVarSnippet, setPendingVarSnippet] = useState<{ snippet: HostSnippet; trigger: ComposerTrigger | null } | null>(null);
  // The id the draft was last sent under, kept until a send under it succeeds (#675).
  const [draftId, setDraftId] = useConversationState<DraftId | null>(`${stateKey}:draftId`, null);
  const [sendToAgent, setSendToAgent] = useConversationState(`${stateKey}:sendToAgent`, true);
  const [sending, setSending] = useConversationState(`${stateKey}:sending`, false);
  // Sent while not connected: held here, and sent once the phone connects (#983).
  const [held, setHeld] = useConversationState(`${stateKey}:held`, false);
  // In flight as a ref too: the held send and a tap can land in the same render.
  const sendInFlight = useRef(false);
  // A send that failed, said for this visit only: a sent message shows in the
  // transcript itself, and nothing about a send outlives leaving the screen.
  // `resend`: the send failed with the connection, and sending the same draft again can help.
  // `stop`: the computer wants the agent stopped first. Its turn has ended, so the status line offers no Stop.
  const [sendFailure, setSendFailure] = useState<{ message: string; resend?: boolean; stop?: boolean } | null>(null);
  const [attachments, setAttachments] = useConversationState<MobileAttachment[]>(`${stateKey}:attachments`, []);
  const uploader = useResumableUploader({
    api: hasResumableUploads ? app.api : null,
    sessionId,
    connected,
    enabled: hasResumableUploads,
  });
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const draftEdited = useRef(false);
  const cacheKey = `terminalx:draft:${hostId}:${sessionId}:${tabId}`;
  const draftIdKey = `terminalx:draft-id:${hostId}:${sessionId}:${tabId}`;

  // Debounced encrypted draft persistence to AsyncStorage (flushed on unmount, cancelled on send success; P-45, S-48).
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftValue = useRef<string | null>(null);
  const draftSaveSeq = useRef(0);
  const persistEncryptedDraft = useCallback((value: string) => {
    const seq = ++draftSaveSeq.current;
    void sealLocalString(value, cacheKey)
      .then((sealed) => {
        if (draftSaveSeq.current === seq) return AsyncStorage.setItem(cacheKey, sealed);
      })
      .catch(() => undefined);
  }, [cacheKey]);
  const cancelDraftSave = useCallback(() => {
    draftSaveSeq.current++;
    if (draftSaveTimer.current) {
      clearTimeout(draftSaveTimer.current);
      draftSaveTimer.current = null;
    }
    pendingDraftValue.current = null;
  }, []);
  const flushDraftSave = useCallback(() => {
    if (draftSaveTimer.current) {
      clearTimeout(draftSaveTimer.current);
      draftSaveTimer.current = null;
    }
    const next = pendingDraftValue.current;
    if (next === null) return;
    pendingDraftValue.current = null;
    persistEncryptedDraft(next);
  }, [persistEncryptedDraft]);
  const scheduleDraftSave = useCallback((value: string) => {
    pendingDraftValue.current = value;
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
    draftSaveTimer.current = setTimeout(() => {
      draftSaveTimer.current = null;
      const toSave = pendingDraftValue.current;
      pendingDraftValue.current = null;
      if (toSave !== null) persistEncryptedDraft(toSave);
    }, DRAFT_SAVE_DEBOUNCE_MS);
  }, [persistEncryptedDraft]);
  useEffect(() => () => flushDraftSave(), [flushDraftSave]);
  useEffect(() => { onSendingChange(sending); }, [onSendingChange, sending]);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(cacheKey).then(async (raw) => {
      if (!active || draftEdited.current || !raw) return;
      const value = isSealedLocalEnvelope(raw) ? await openLocalString(raw, cacheKey) : raw;
      if (active && !draftEdited.current && value) setDraft((current) => current || value);
    }).catch(() => undefined);
    // A draft whose send failed goes again under the same id after the app
    // was closed (#675). Not once the person has typed or sent: a send that
    // succeeded retired the id.
    void AsyncStorage.getItem(draftIdKey).then((value) => {
      const saved = readDraftId(value);
      if (active && !draftEdited.current && saved) setDraftId((current) => current ?? saved);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [cacheKey, draftIdKey, setDraft, setDraftId]);

  // Over the keyboard the composer needs no room for the home indicator.
  const keyboardShown = useKeyboardShown();

  // Speaking into the composer: what is said goes after what was already typed.
  const typedBefore = useRef("");
  const twoWayVoice = useTwoWayVoice();
  const voicePlatform = useMemo<MobilePlatformInfo>(() => {
    const rawOs = Platform?.OS;
    const os: MobilePlatformInfo["os"] =
      rawOs === "ios" || rawOs === "android" || rawOs === "web" ? rawOs : "unknown";
    return { os, osVersion: Platform?.Version ?? 0 };
  }, []);
  const duplexVoiceApi = useMemo(
    () =>
      typeof app.api?.hasVoiceDuplex === "function"
      && typeof app.api?.voiceStart === "function"
      && typeof app.api?.voiceStop === "function"
      && typeof app.api?.voiceInterrupt === "function"
      && typeof app.api?.voiceSendAudioChunk === "function"
      && typeof app.api?.voiceStatus === "function"
        ? app.api
        : null,
    [app.api],
  );
  const duplexVoice = useDuplexVoiceTransport({
    api: duplexVoiceApi,
    sessionId,
    tabId,
    platform: voicePlatform,
    onTranscript: (spoken, isFinal) => {
      if (!isFinal || !spoken.trim()) return;
      draftEdited.current = true;
      setHeld(false);
      setDraft((current) => {
        const next = current.trim() ? `${current.trimEnd()} ${spoken.trim()}` : spoken.trim();
        scheduleDraftSave(next);
        return next;
      });
    },
  });
  const [voiceLevels, setVoiceLevels] = useState<number[]>(() => Array<number>(20).fill(0));
  const [pttPressed, setPttPressed] = useState(false);
  const [voiceErrorDismissed, setVoiceErrorDismissed] = useState(false);
  useEffect(() => {
    if (!duplexVoice.snapshot.active) return;
    const level = Math.max(duplexVoice.snapshot.inputLevel, duplexVoice.snapshot.rms);
    setVoiceLevels((prev) => [...prev.slice(1), Math.max(0, Math.min(1, level))]);
  }, [duplexVoice.snapshot.active, duplexVoice.snapshot.inputLevel, duplexVoice.snapshot.rms]);

  const dictation = useDictation((said) => {
    draftEdited.current = true;
    setHeld(false);
    const next = typedBefore.current ? `${typedBefore.current} ${said}` : said;
    setDraft(next);
    setSendFailure(null);
    scheduleDraftSave(next);
  }, {
    onVolumeLevel: (level) => {
      if (twoWayVoice.active) twoWayVoice.handleInputVolume(level);
      if (duplexVoice.snapshot.active) duplexVoice.transport.handleInputVolume(level);
    },
  });
  const beginDictation = async () => {
    if (readAloud.state !== "idle") void readAloud.stop();
    typedBefore.current = draft.trimEnd();
    await dictation.start();
  };
  // Cancelled, what was said goes: the draft is what it was before.
  const cancelDictation = () => {
    dictation.cancel();
    if (twoWayVoice.active) twoWayVoice.interrupt(true);
    setDraft(typedBefore.current);
    scheduleDraftSave(typedBefore.current);
  };

  const startVoiceMode = async () => {
    if (!hasVoiceDuplex || !canDrive || !available || !connected || isViewer) return;
    if (readAloud.state !== "idle") void readAloud.stop();
    if (dictation.listening) dictation.cancel();
    setVoiceErrorDismissed(false);
    setPttPressed(false);
    await duplexVoice.start({
      vadMode: duplexVoice.snapshot.vadMode,
      bargeInEnabled: true,
    });
  };
  const stopVoiceMode = async () => {
    setPttPressed(false);
    await duplexVoice.stop(true);
  };
  const toggleVoiceMode = () => {
    if (duplexVoice.snapshot.active || duplexVoice.snapshot.starting) {
      void stopVoiceMode();
    } else {
      void startVoiceMode();
    }
  };
  const handleChangeVadMode = (mode: VoiceVadMode) => {
    duplexVoice.setVadMode(mode);
    setPttPressed(false);
    duplexVoice.transport.setMuted(mode === "push_to_talk");
  };
  const handlePttPressIn = () => {
    setPttPressed(true);
    duplexVoice.transport.setMuted(false);
  };
  const handlePttPressOut = () => {
    setPttPressed(false);
    duplexVoice.transport.setMuted(true);
    void duplexVoice.transport.sendPcmFrame(new Uint8Array(2), { isFinal: true });
  };

  /** "Continue": `id` names the turn it follows, so the agent gets it once. */
  const goOn = async (id: string) => {
    if (sending || sendInFlight.current) return;
    sendInFlight.current = true;
    setSending(true);
    setSendFailure(null);
    try {
      const sent = await app.api.sendSession(tabId, CONTINUE_PROMPT, [], id);
      if (!sent.sent) setSendFailure({ message: sent.message });
    } catch (error) {
      setSendFailure({ message: screenMessage(error, "The agent could not be asked to continue.") });
    } finally {
      sendInFlight.current = false;
      setSending(false);
    }
  };
  /** `released`: the held message, now that the phone is connected (from this screen or from the app, if it was left). */
  const send = async (released = false) => {
    if (!available) return;
    const text = draft.trim();
    const hasAnyAttachments = attachments.length > 0 || uploader.items.length > 0;
    if (!text && !hasAnyAttachments) return;
    // What was heard is in the draft already: a result still on its way would come after the send.
    if (dictation.listening) dictation.cancel();
    if (twoWayVoice.active) twoWayVoice.markProcessing();
    if (!connected && !released) {
      // Held, and sent once the phone connects, even if this chat is left: the box keeps it meanwhile, and editing it takes it back.
      draftEdited.current = true;
      setHeld(true);
      holdSend(stateKey, hostId, () => sendLatest.current(true));
      setSendFailure(null);
      return;
    }
    if (sending || sendInFlight.current) return;
    sendInFlight.current = true;
    setHeld(false);
    draftEdited.current = true;
    setSending(true);
    setSendFailure(null);
    const showError = (message: string) => {
      const stopFirst = stopFirstNotice(message);
      setSendFailure({ message: `Message not sent: ${stopFirst ?? message}`, stop: stopFirst !== null });
      app.connection.reportError("Session message failed", message);
    };
    try {
      // The reply can be lost after the Mac has the message. Sending the same
      // draft again goes under the same id, and a Mac that has it answers as
      // it did the first time instead of taking it twice (#675).
      const attachmentKeys = [
        ...attachments.map(({ id }) => id),
        ...uploader.items.map(({ uploadId }) => uploadId),
      ];
      const sendId = draftIdFor(draftId, draftContent(sendToAgent ? "agent" : "note", text, attachmentKeys));
      if (sendId !== draftId) {
        setDraftId(sendId);
        // Saved before the message can reach the Mac, for a retry after the app is closed.
        await AsyncStorage.setItem(draftIdKey, JSON.stringify(sendId)).catch(() => undefined);
      }
      // A message for the agent is one request, and the transcript shows it
      // as the turn's prompt. Saving it as a note first showed it twice, and
      // a failed promotion left a note behind for every retry (#541).
      // A failed send leaves the draft and its attachments where they are.
      if (sendToAgent) {
        let uploadedRefs: { uploadId: string; name?: string; mediaType?: string }[] = [];
        if (uploader.items.length > 0) {
          const uploaded = await uploader.waitForAll();
          if (!uploaded.ok) return showError(uploaded.message);
          uploadedRefs = uploaded.refs;
        }
        const inputs = attachments.map(({ mediaType, data, name }) => ({ mediaType, data, name }));
        const sent = uploadedRefs.length
          ? await app.api.sendSession(tabId, text, inputs, sendId.id, offersAutoPr, uploadedRefs)
          : await app.api.sendSession(tabId, text, inputs, sendId.id, ...(offersAutoPr ? [true] : []));
        if (!sent.sent) return showError(sent.message);
        if (sent.queued) {
          await onQueuedSend({
            id: sendId.id,
            text,
            inputs,
            ...(uploadedRefs.length ? { uploadedRefs } : {}),
            createdAt: Date.now(),
            // As it was when Send was pressed: the message comes after it.
            ...(events.length ? { afterSeq: events[events.length - 1].seq } : {}),
          });
        }
      } else {
        // Files still held from the agent's message are not a note's: said, and never dropped with it.
        if (hasAnyAttachments) return showError("A worktree note takes no files. Remove them, or switch back to the agent.");
        const posted = await app.api.postNote(sessionId, text, sendId.id);
        if (!posted.sent) return showError(posted.message);
        onNotePosted(posted.note);
      }
      cancelDraftSave();
      setDraft("");
      setDraftId(null);
      setAttachments([]);
      uploader.clearAll();
      setAttachmentError(null);
      await Promise.all([AsyncStorage.removeItem(cacheKey), AsyncStorage.removeItem(draftIdKey)]);
    } catch (error) {
      // The connection's own failures are said in plain words, never in their raw text (#983).
      const problem = connectionProblem(error) ?? (isTransportError(error) ? "dropped" : null);
      if (!problem) return showError(screenMessage(error, "The host could not send this message."));
      // The connection failed, not the Mac: say so in plain words, and offer
      // the same draft again for when it is back (#670). The code is logged.
      app.connection.reportError("Session message failed", error);
      // A Mac that never answered most likely has it: sending it again could
      // give the agent the same prompt twice, or add the note twice (#675).
      if (mayHaveArrived(problem)) {
        return setSendFailure({ message: sendToAgent
          ? `Not confirmed: ${problemText(problem)}, so the message may have reached the agent. Check the conversation before sending it again.`
          : `Not confirmed: ${problemText(problem)}, so the note may have been added. Check the notes before adding it again.` });
      }
      setSendFailure({ message: `Not sent: ${problemText(problem)}. Your message is still in the box.`, resend: canRetry(problem) });
    } finally {
      sendInFlight.current = false;
      setSending(false);
    }
  };
  // A held message goes once, as soon as the phone is connected: from here while this chat is open
  // (it knows the conversation is still on the Mac), else from the app (#983). The latest render's
  // send is kept for that, with what is in the box.
  const sendLatest = useRef(send);
  sendLatest.current = send;
  useEffect(() => showConversation(stateKey), [stateKey]);
  useEffect(() => {
    if (!held) releaseSend(stateKey);
    else if (connected) void takeHeldSend(stateKey)?.();
  }, [connected, held, stateKey]);

  /** Adds picked files: streams via resumable chunked uploader (no 5 MB limit) when supported. */
  const addPicked = async (assets: { uri: string; name: string; mimeType?: string | null; size?: number | null; base64?: string | null; id: string }[]) => {
    const existingCount = attachments.length + uploader.items.length;
    if (hasResumableUploads) {
      const toEnqueue: { id: string; uri: string; name: string; mediaType: string; size: number; base64?: string | null }[] = [];
      for (const asset of assets) {
        if (existingCount + toEnqueue.length >= MAX_ATTACHMENT_COUNT) {
          setAttachmentError(`You can attach up to ${MAX_ATTACHMENT_COUNT} files.`);
          break;
        }
        const mediaType = asset.mimeType?.toLowerCase() || "application/octet-stream";
        let size = asset.size ?? 0;
        if (!size && asset.base64) {
          size = base64Size(asset.base64);
        }
        if (!size && asset.uri) {
          try {
            const info = new ExpoFile(asset.uri);
            if (typeof info.size === "number" && info.size > 0) size = info.size;
          } catch {
            // Resolved lazily by openUploadChunkReader when reading the file.
          }
        }
        toEnqueue.push({
          id: asset.id,
          uri: asset.uri,
          name: asset.name,
          mediaType,
          size,
          base64: asset.base64 ?? null,
        });
      }
      if (toEnqueue.length) uploader.enqueue(toEnqueue);
      return;
    }

    // Legacy inline fallback for older desktop hosts without `resumableUploads: 1`.
    const picked: MobileAttachment[] = [];
    let totalBytes = attachments.reduce((total, attachment) => total + attachment.size, 0);
    for (const asset of assets) {
      if (attachments.length + picked.length >= MAX_ATTACHMENT_COUNT) {
        setAttachmentError(`You can attach up to ${MAX_ATTACHMENT_COUNT} files.`);
        break;
      }
      const mediaType = asset.mimeType?.toLowerCase() || "application/octet-stream";
      const size = asset.size ?? 0;
      if (size && totalBytes + size > LEGACY_INLINE_ATTACHMENT_BYTES) {
        setAttachmentError("Update TerminalX on your computer to upload files larger than 5 MB.");
        continue;
      }
      const data = asset.base64 ?? await new ExpoFile(asset.uri).base64();
      const actualSize = base64Size(data) || size;
      if (totalBytes + actualSize > LEGACY_INLINE_ATTACHMENT_BYTES) {
        setAttachmentError("Update TerminalX on your computer to upload files larger than 5 MB.");
        continue;
      }
      const resolved = resolveImageAttachmentMeta(data, mediaType, asset.name);
      totalBytes += actualSize;
      picked.push({ id: asset.id, uri: asset.uri, name: resolved.name, mediaType: resolved.mediaType, data, size: actualSize });
    }
    if (picked.length) setAttachments((current) => [...current, ...picked]);
  };

  const pickAttachments = async () => {
    setAttachmentError(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        multiple: true,
        copyToCacheDirectory: true,
        base64: !hasResumableUploads,
      });
      if (result.canceled) return;
      await addPicked(result.assets.map((asset, index) => ({ ...asset, id: `${asset.uri}:${asset.lastModified}:${index}` })));
    } catch {
      setAttachmentError("This file could not be attached. Please try another file.");
    }
  };

  /** Photos and videos from the library, through the system's picker. */
  const pickPhotos = async () => {
    setAttachmentError(null);
    try {
      const remaining = Math.max(1, MAX_ATTACHMENT_COUNT - attachments.length - uploader.items.length);
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: hasResumableUploads ? ["images", "videos"] : ["images"],
        allowsMultipleSelection: true,
        selectionLimit: remaining,
        quality: hasResumableUploads ? 0.9 : 0.7,
        base64: !hasResumableUploads,
      });
      if (result.canceled) return;
      await addPicked(result.assets.map((asset, index) => {
        const isVideo = asset.type === "video" || asset.mimeType?.toLowerCase().startsWith("video/");
        const defaultName = isVideo ? `Video ${index + 1}.mp4` : `Photo ${index + 1}.jpg`;
        const fileName = asset.fileName
          ? (hasResumableUploads || isVideo ? asset.fileName : asset.fileName.replace(/\.(heic|heif|png)$/i, ".jpg"))
          : defaultName;
        return {
          id: `${asset.assetId ?? asset.uri}:${index}`,
          uri: asset.uri,
          name: fileName,
          mimeType: isVideo ? (asset.mimeType || "video/mp4") : (asset.base64 ? "image/jpeg" : (asset.mimeType || "image/jpeg")),
          size: asset.fileSize ?? null,
          base64: hasResumableUploads ? null : asset.base64,
        };
      }));
    } catch {
      setAttachmentError("This photo or video could not be attached. Please try another one.");
    }
  };

  /** Take a photo directly with the camera and attach it as JPEG (PRO-630 `30.04`). */
  const hasCameraPicker = () => {
    try {
      return Object.prototype.hasOwnProperty.call(ImagePicker, "launchCameraAsync") && typeof ImagePicker.launchCameraAsync === "function";
    } catch {
      return false;
    }
  };
  const takePhoto = async () => {
    setAttachmentError(null);
    try {
      if (Object.prototype.hasOwnProperty.call(ImagePicker, "requestCameraPermissionsAsync") && typeof ImagePicker.requestCameraPermissionsAsync === "function") {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          setAttachmentError("Camera permission is needed to take a photo. Allow Camera access in Settings.");
          return;
        }
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ["images"],
        quality: 0.7,
        base64: true,
      });
      if (result.canceled || !result.assets?.length) return;
      await addPicked(result.assets.map((asset, index) => ({
        id: `camera:${asset.assetId ?? asset.uri}:${Date.now()}:${index}`,
        uri: asset.uri,
        name: asset.fileName?.replace(/\.(heic|heif|png)$/i, ".jpg") ?? `Camera photo ${index + 1}.jpg`,
        mimeType: asset.base64 ? "image/jpeg" : asset.mimeType,
        size: null,
        base64: asset.base64,
      })));
    } catch {
      setAttachmentError("Could not capture a photo. Please try again.");
    }
  };

  // PRO-630 Rich Composer: `@` & `/` autocomplete, saved prompt snippets, and editable held queue.
  const snippetsCtrl = usePromptSnippets(hasComposerExtras ? app.api : null, {
    deviceScope,
    autoLoad: hasComposerExtras && connected,
  });
  const autocomplete = useComposerAutocomplete(hasComposerExtras ? app.api : null, {
    sessionId,
    tabId,
    harness,
    draft,
    cursor: cursor ?? draft.length,
    snippets: snippetsCtrl.snippets,
    enabled: hasComposerExtras && connected && sendToAgent && !isViewer,
  });
  const heldQueueCtrl = useHeldQueueController(hasComposerExtras ? app.api : null, sessionId, tabId, {
    deviceScope,
  });

  useEffect(() => {
    if (!hasComposerExtras || !connected) return;
    void heldQueueCtrl.refresh();
    const detach = app.connection.onEvent((event) => {
      if (event.method === "session.queueChanged") void heldQueueCtrl.refresh();
    });
    return () => { detach(); };
  }, [hasComposerExtras, connected, app.connection, heldQueueCtrl.refresh]);

  const effectiveHeldQueue = useMemo(
    () => (hasComposerExtras ? heldQueueCtrl.queue?.held ?? heldQueueFrom(events, null) : null),
    [hasComposerExtras, heldQueueCtrl.queue, events],
  );

  const activeTriggerKey = autocomplete.trigger
    ? `${autocomplete.trigger.kind}:${autocomplete.trigger.start}:${autocomplete.trigger.query}`
    : null;
  const showMentionPopover = Boolean(hasComposerExtras && autocomplete.trigger && activeTriggerKey !== dismissedTriggerKey);

  const updateDraftValue = useCallback((next: string, nextCursor?: number) => {
    draftEdited.current = true;
    setDraft(next);
    setCursor(nextCursor ?? next.length);
    setDismissedTriggerKey(null);
    setHeld(false);
    setSendFailure(null);
    scheduleDraftSave(next);
  }, [setDraft, setHeld, scheduleDraftSave]);

  const insertSnippetBody = useCallback((body: string, triggerToReplace: ComposerTrigger | null) => {
    if (triggerToReplace) {
      const applied = applyComposerTrigger(draft, triggerToReplace, body);
      updateDraftValue(applied.text, applied.cursor);
      return;
    }
    const separator = draft.length > 0 && !/\s$/.test(draft) ? "\n" : "";
    const next = `${draft}${separator}${body}`;
    updateDraftValue(next, next.length);
  }, [draft, updateDraftValue]);

  const handleSelectSnippet = useCallback((snippet: HostSnippet, triggerToReplace: ComposerTrigger | null) => {
    setSnippetsOpen(false);
    if (extractSnippetVariables(snippet.body).length > 0) {
      setPendingVarSnippet({ snippet, trigger: triggerToReplace });
    } else {
      insertSnippetBody(snippet.body, triggerToReplace);
    }
  }, [insertSnippetBody]);

  // An image pasted into the message field becomes an attachment, as a chat app's does.
  const composerFocused = useRef(false);
  const onPastedImage = useRef<(image: PastedImage) => void>(() => undefined);
  onPastedImage.current = (image) => {
    if (!sendToAgent) return setAttachmentError("Images go to the agent: switch back from the worktree note to attach one.");
    const uri = image.uri ?? (image.data ? `data:image/jpeg;base64,${image.data}` : "");
    if (!uri) return;
    setAttachmentError(null);
    const id = `paste:${Date.now()}`;
    void addPicked([{ id, uri, name: "Pasted image.jpg", mimeType: "image/jpeg", size: null, base64: image.data ?? null }]);
  };
  useEffect(() => addPasteImageListener((image) => { if (composerFocused.current) onPastedImage.current(image); }), []);

  // Once the wait is a real one, the box says a message waits for the connection.
  const placeholder = !available
    ? "This conversation is no longer available"
    : isViewer
      ? "View-only device · cannot send messages"
      : state === "waiting" || state === "offline"
        ? "Message sends when connected"
        : harness
          ? `Message ${providerName(harness)}`
          : "Message this session";

  /** The image on the clipboard, as if pasted into the message field (Android, where the keyboard cannot). */
  const pasteClipboardImage = async () => {
    try {
      const data = await clipboardImage();
      if (data) onPastedImage.current({ data, width: 0, height: 0 });
      else setAttachmentError("There is no image on the clipboard to paste.");
    } catch {
      setAttachmentError("The image on the clipboard could not be pasted.");
    }
  };

  /** The + button: photos, camera, files, or snippets, from the system's own chooser. */
  const canTakePhoto = canDrive && hasCameraPicker();
  const chooseAttachment = () => {
    // A note takes no attachments: offered only while there are none.
    const choices = [
      "Photo library",
      ...(canTakePhoto ? ["Take photo"] : []),
      "Choose file",
      ...(pasteFromMenu() ? ["Paste image"] : []),
      ...(hasComposerExtras ? ["Prompt snippets"] : []),
      ...(attachments.length || uploader.items.length ? [] : ["Worktree note"]),
    ];
    showChoices("Add attachment", choices, (choice) => {
      if (choice === "Photo library") void pickPhotos();
      else if (choice === "Take photo") void takePhoto();
      else if (choice === "Choose file") void pickAttachments();
      else if (choice === "Paste image") void pasteClipboardImage();
      else if (choice === "Prompt snippets") setSnippetsOpen(true);
      else if (choice === "Worktree note") { setSendToAgent(false); setSendFailure(null); }
    });
  };

  // Not connected, a message can still be sent: it is held, and goes once the phone connects.
  // An unavailable/deleted conversation or Viewer device cannot accept or queue new messages.
  const sendDisabled = !available || isViewer || (!draft.trim() && !attachments.length && !uploader.items.length) || sending || held;
  // The model, effort and mode stay in place while not connected, dimmed (#983).
  const dimmed = connected ? undefined : styles.dimmed;
  const autoPrView = sendToAgent && offersAutoPr ? autoPr.view : null;
  const openAutoPr = () => { Keyboard.dismiss(); setAutoPrOpen(true); autoPr.refresh(); };

  return <SessionControls sessionId={sessionId} tabId={tabId} events={events} asks={asks} connected={connected} deviceScope={hasComposerExtras ? deviceScope : undefined} onOpenTab={onOpenTab}>{(controls) => {
    // Send stays Send while the agent works; the turn is stopped from the status line (22.03).
    const ready = !sendDisabled;
    const action = <Pressable accessibilityRole="button" accessibilityLabel="Send" disabled={sendDisabled} hitSlop={6} onPress={() => void send()} style={[styles.send, { backgroundColor: ready ? palette.ink : palette.card, borderColor: ready ? palette.ink : palette.border, opacity: ready ? 1 : 0.45 }]}><ArrowUp size={16} color={ready ? palette.page : palette.muted} strokeWidth={2.4} /></Pressable>;
    // A long press on the line's Stop stops the whole session, after asking.
    const stopSession = controls ? () => Alert.alert("Stop this session?", "The agent stops, and its conversation stays.", [{ text: "Cancel", style: "cancel" }, { text: "Stop", style: "destructive", onPress: controls.stop }]) : undefined;
    // Opaque composer dock with a soft top fade so scrolled bubbles never bleed behind StatusLine or Stop.
    return <View onLayout={({ nativeEvent }) => onHeightChange(nativeEvent.layout.height)} style={[styles.composer, styles.dock, { backgroundColor: palette.page, paddingBottom: (keyboardShown ? 0 : composerBottomInset) + 8 }]}>
      <EdgeFade edge="bottom" height={20} style={{ bottom: composerHeight }} />
      {controls?.panel}
      {hasComposerExtras ? (
        <HeldQueueTray
          held={effectiveHeldQueue}
          canEdit={heldQueueCtrl.canEdit}
          pendingItemId={heldQueueCtrl.pendingItemId}
          error={heldQueueCtrl.error}
          onEdit={(itemId, text) => heldQueueCtrl.editQueued(itemId, text)}
          onCancel={(itemId) => heldQueueCtrl.cancelQueued(itemId)}
          onSendNow={(itemId) => heldQueueCtrl.sendQueuedNow(itemId)}
        />
      ) : null}
      {showMentionPopover ? (
        <MentionPopover
          trigger={autocomplete.trigger}
          files={autocomplete.files}
          subagents={autocomplete.subagents}
          commands={autocomplete.commands}
          snippets={autocomplete.matchingSnippets}
          loadingFiles={autocomplete.loadingFiles}
          loadingCommands={autocomplete.loadingCommands}
          error={autocomplete.error}
          onSelectFile={(hit) => {
            if (!autocomplete.trigger) return;
            const applied = applyComposerTrigger(draft, autocomplete.trigger, formatFileMention(hit.path));
            updateDraftValue(applied.text, applied.cursor);
          }}
          onSelectSubagent={(agent) => {
            if (!autocomplete.trigger) return;
            const applied = applyComposerTrigger(draft, autocomplete.trigger, formatSubagentMention(agent.name));
            updateDraftValue(applied.text, applied.cursor);
          }}
          onSelectCommand={(cmd) => {
            if (!autocomplete.trigger) return;
            const applied = applyComposerTrigger(draft, autocomplete.trigger, formatSlashInsertion(cmd.name));
            updateDraftValue(applied.text, applied.cursor);
          }}
          onSelectSnippet={(snippet) => handleSelectSnippet(snippet, autocomplete.trigger)}
          onDismiss={() => setDismissedTriggerKey(activeTriggerKey)}
        />
      ) : null}
      {attachments.length ? <View style={styles.attachments}>{attachments.map((attachment) => <View key={attachment.id} style={styles.attachment}>{attachment.mediaType.startsWith("image/") ? <Image source={{ uri: attachment.uri }} accessibilityLabel={attachment.name} style={styles.attachmentImage} /> : <View accessibilityLabel={attachment.name} style={[styles.attachmentImage, styles.fileAttachment, { backgroundColor: palette.raised }]}><FileText size={22} color={palette.muted} /><Text numberOfLines={1} style={[styles.fileAttachmentName, { color: palette.muted }]}>{attachment.name}</Text></View>}<Pressable accessibilityRole="button" accessibilityLabel={`Remove ${attachment.name}`} hitSlop={11} onPress={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))} style={styles.removeAttachment}><X size={13} color="#fff" /></Pressable></View>)}</View> : null}
      {uploader.items.length ? (
        <View style={styles.uploadList} testID="resumable-upload-tray">
          {uploader.items.map((item: ResumableUploadItem) => {
            const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.uploadedBytes / item.totalBytes) * 100)) : 0;
            const isVideo = item.mediaType.startsWith("video/");
            const isImage = item.mediaType.startsWith("image/");
            const statusText =
              item.status === "completed"
                ? `Uploaded · ${formatUploadBytes(item.totalBytes)}`
                : item.status === "waiting_reconnect"
                  ? `Waiting for connection… ${pct}% (${formatUploadBytes(item.uploadedBytes)} / ${formatUploadBytes(item.totalBytes)})`
                  : item.status === "paused"
                    ? `Paused · ${pct}% (${formatUploadBytes(item.uploadedBytes)} / ${formatUploadBytes(item.totalBytes)})`
                    : item.status === "finalizing"
                      ? "Finalizing…"
                      : item.status === "failed"
                        ? (item.error || "Upload failed")
                        : `Uploading ${pct}% · ${formatUploadBytes(item.uploadedBytes)} / ${formatUploadBytes(item.totalBytes)}`;
            return (
              <View
                key={item.id}
                testID={`upload-item-${item.id}`}
                style={[styles.uploadRow, { backgroundColor: palette.card, borderColor: item.status === "failed" ? palette.danger : palette.border }]}
              >
                <View style={[styles.uploadIconBox, { backgroundColor: palette.raised }]}>
                  {isImage ? (
                    <Image source={{ uri: item.uri }} style={styles.uploadThumb} />
                  ) : isVideo ? (
                    <Film size={16} color={palette.accent} />
                  ) : (
                    <FileText size={16} color={palette.muted} />
                  )}
                </View>
                <View style={styles.flex}>
                  <Text numberOfLines={1} style={[styles.uploadName, { color: palette.ink }]}>{item.name}</Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.uploadMeta,
                      { color: item.status === "failed" ? palette.danger : item.status === "completed" ? palette.success : palette.muted },
                    ]}
                  >
                    {statusText}
                  </Text>
                  {item.status !== "completed" && item.status !== "failed" ? (
                    <View style={[styles.uploadTrack, { backgroundColor: palette.raised }]}>
                      <View
                        style={[
                          styles.uploadFill,
                          {
                            width: `${pct}%`,
                            backgroundColor: item.status === "waiting_reconnect" || item.status === "paused" ? palette.warning : palette.accent,
                          },
                        ]}
                      />
                    </View>
                  ) : null}
                </View>
                {item.status === "uploading" || item.status === "queued" ? (
                  <Pressable
                    testID={`upload-pause-${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Pause upload ${item.name}`}
                    hitSlop={8}
                    onPress={() => uploader.pause(item.id)}
                    style={[styles.uploadActionBtn, { backgroundColor: palette.raised }]}
                  >
                    <Pause size={13} color={palette.ink} />
                  </Pressable>
                ) : item.status === "paused" || item.status === "failed" ? (
                  <Pressable
                    testID={`upload-resume-${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Resume upload ${item.name}`}
                    hitSlop={8}
                    onPress={() => uploader.resume(item.id)}
                    style={[styles.uploadActionBtn, { backgroundColor: palette.raised }]}
                  >
                    <Play size={13} color={palette.accent} />
                  </Pressable>
                ) : item.status === "completed" ? (
                  <Check size={15} color={palette.success} />
                ) : null}
                <Pressable
                  testID={`upload-cancel-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${item.name}`}
                  hitSlop={8}
                  onPress={() => uploader.cancel(item.id)}
                  style={[styles.uploadActionBtn, { backgroundColor: palette.raised }]}
                >
                  <X size={13} color={palette.muted} />
                </Pressable>
              </View>
            );
          })}
        </View>
      ) : null}
      {attachmentError ? (
        <View style={[styles.feedbackCard, { backgroundColor: palette.card, borderColor: palette.danger }]}>
          <Text style={[styles.attachmentError, styles.flex, { color: palette.danger }]}>{attachmentError}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss attachment error" hitSlop={10} onPress={() => setAttachmentError(null)}>
            <X size={14} color={palette.muted} />
          </Pressable>
        </View>
      ) : null}
      {dictation.error && !(state === "connecting" && isTransportError(new Error(dictation.error))) ? (
        <View style={[styles.feedbackCard, { backgroundColor: palette.card, borderColor: palette.danger }]}>
          <Text accessibilityLiveRegion="polite" style={[styles.attachmentError, styles.flex, { color: palette.danger }]}>{dictation.error}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss dictation error" hitSlop={10} onPress={dictation.clearError}>
            <X size={14} color={palette.muted} />
          </Pressable>
        </View>
      ) : null}
      {/* What is done, open and next, as the desktop's standing line says it. */}
      <ProgressLine key={stateKey} progress={progress} chatKey={stateKey} stateBelow={connected && !!status}
        action={continueId ? <Button label="Continue" kind="secondary" size="small" disabled={sending} onPress={() => void goOn(continueId)} /> : null} />
      {/* What the agent is doing now, right under the latest card and over the composer (22.03). Not connected, the line would only repeat what was true when the phone last heard: it goes, and the connection says why (22.01). */}
      {connected ? <StatusLine state={status} onStop={controls && !isViewer ? (goesOn ? controls.stop : controls.interrupt) : undefined} onStopSession={isViewer ? undefined : stopSession} stopping={!!controls?.working} /> : null}
      {/* PRO-642: Active Full-Duplex Voice Mode bar (phases, waveform, barge-in, PTT, recovery). */}
      {hasVoiceDuplex && canDrive ? (
        <VoiceModeBar
          snapshot={voiceErrorDismissed ? { ...duplexVoice.snapshot, lastError: null } : duplexVoice.snapshot}
          levels={voiceLevels}
          agentName={agentLabel}
          pttPressed={pttPressed}
          onStart={() => void startVoiceMode()}
          onStop={() => void stopVoiceMode()}
          onInterrupt={() => void duplexVoice.interrupt("user_interrupt", true)}
          onToggleMute={() => { duplexVoice.toggleMute(); }}
          onChangeVadMode={handleChangeVadMode}
          onPushToTalkPressIn={handlePttPressIn}
          onPushToTalkPressOut={handlePttPressOut}
          onResume={() => void startVoiceMode()}
          onDismissError={() => setVoiceErrorDismissed(true)}
        />
      ) : null}
      {/* PRO-642: Per-message Read Aloud (TTS) playback bar. */}
      {readAloud.state !== "idle" ? (
        <ReadingAloudBar
          snapshot={readAloud.snapshot}
          speakerLabel={agentLabel}
          onTogglePause={() => void readAloud.togglePause()}
          onStop={() => void readAloud.stop()}
          onChangeRate={readAloud.setRate}
        />
      ) : null}
      {/* A held message is still to go, so the line says so until it does (#983); nothing else about a send is kept. */}
      {available && held && !sendFailure ? (
        <View style={[styles.feedbackCard, styles.feedbackLine, { backgroundColor: palette.card, borderColor: palette.border }]}>
          <Text accessibilityLiveRegion="polite" style={[styles.sendFeedback, { color: palette.muted }]}>Sends when connected.</Text>
        </View>
      ) : null}
      {sendFailure ? (
        <View style={[styles.feedbackCard, styles.feedbackLine, { backgroundColor: palette.card, borderColor: palette.danger }]}>
          <Text accessibilityLiveRegion="polite" style={[styles.sendFeedback, { color: palette.danger }]}>{sendFailure.message}</Text>
          {sendFailure.resend ? <Button label="Resend" kind="secondary" disabled={sendDisabled} onPress={() => void send()} style={styles.resend} /> : null}
          {sendFailure.stop && stopSession ? <Button label="Stop session" kind="secondary" disabled={!connected || controls?.working} onPress={stopSession} style={styles.resend} /> : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss send error" hitSlop={10} onPress={() => setSendFailure(null)}>
            <X size={14} color={palette.muted} />
          </Pressable>
        </View>
      ) : null}
      {/* As 22.01 and 22.03 draw it: the message on top, and beneath it what to send it with. */}
      <Glass style={styles.inputGlass}>
        {!sendToAgent ? <View style={styles.noteBanner}><StickyNote size={14} color={palette.warning} /><Text style={[styles.noteBannerText, { color: palette.muted }]}>Worktree note · not sent to the agent</Text><Pressable accessibilityRole="button" accessibilityLabel="Send to agent" hitSlop={14} onPress={() => { setSendToAgent(true); setSendFailure(null); }}><X size={15} color={palette.muted} /></Pressable></View> : null}
        <TextInput value={draft} editable={available && !sending && !isViewer} autoFocus={false} onFocus={() => { composerFocused.current = true; }} onBlur={() => { composerFocused.current = false; }} onSelectionChange={({ nativeEvent }) => setCursor(nativeEvent.selection.end)} onChangeText={(value) => { draftEdited.current = true; setDraft(value); setCursor(value.length); setDismissedTriggerKey(null); setHeld(false); setSendFailure(null); scheduleDraftSave(value); }} multiline placeholder={dictation.listening ? "Listening…" : placeholder} placeholderTextColor={palette.faint} style={[styles.composeInput, { color: palette.ink }]} />
        {dictation.listening ? <View style={styles.toolbar}>
          {/* Listening, as the best chat apps show it: cancel, the voice as it is heard, stop and keep, or send. */}
          <IconButton label="Cancel dictation" icon={<X size={20} color={palette.ink} strokeWidth={2.2} />} onPress={cancelDictation} />
          <Waveform levels={dictation.levels} />
          <IconButton label="Stop dictation" icon={<Square size={14} color={palette.ink} fill={palette.ink} />} onPress={dictation.stop} />
          {action}
        </View> : <View style={styles.toolbar}>
          {sendToAgent ? <IconButton label="Add attachment" icon={<Plus size={20} color={palette.ink} strokeWidth={2} />} disabled={!available || sending || isViewer} onPress={chooseAttachment} /> : null}
          <ChipStrip last={autoPrView && ((named) => <AutoPrChip view={autoPrView} named={named} dimmed={!connected} onPress={openAutoPr} />)}>
            {controls ? <>
              {/* The model and its effort in one line, the model bold; each opens its own picker. */}
              <View style={[styles.model, dimmed]}>
                <Pressable accessibilityRole="button" accessibilityLabel={controls.settings.model.label} disabled={controls.settings.model.disabled} hitSlop={CHIP_SLOP.model} onPress={controls.settings.model.open}><Text numberOfLines={1} style={[styles.modelText, { color: palette.ink }]}>{controls.settings.model.label}</Text></Pressable>
                {controls.settings.effort ? <Pressable accessibilityRole="button" accessibilityLabel={controls.settings.effort.label} disabled={controls.settings.effort.disabled} hitSlop={CHIP_SLOP.effort} onPress={controls.settings.effort.open}><Text numberOfLines={1} style={[styles.effortText, { color: palette.muted }]}>{controls.settings.effort.label}</Text></Pressable> : null}
              </View>
              {/* Off, fast mode is a choice in the model sheet; on, it is said here, where a tap turns it off. */}
              {controls.settings.fastMode?.enabled ? (
                <Pressable
                  accessibilityRole="switch"
                  accessibilityLabel="Fast mode on"
                  accessibilityState={{ checked: controls.settings.fastMode.enabled, disabled: controls.settings.fastMode.disabled }}
                  disabled={controls.settings.fastMode.disabled}
                  hitSlop={8}
                  onPress={controls.settings.fastMode.toggle}
                  style={[styles.fastChip, dimmed, { borderColor: controls.settings.fastMode.enabled ? palette.accent : palette.border, backgroundColor: controls.settings.fastMode.enabled ? palette.selected : "transparent" }]}
                >
                  <Zap size={12} color={controls.settings.fastMode.enabled ? palette.accent : palette.muted} />
                  <Text style={[styles.fastChipText, { color: controls.settings.fastMode.enabled ? palette.accent : palette.muted }]}>Fast</Text>
                </Pressable>
              ) : null}
              {/* The permission mode as a mark alone, named for assistive technology; Full access by its own shape, not a colour. */}
              <Pressable accessibilityRole="button" accessibilityLabel={`Permission mode: ${controls.settings.mode.label}`} disabled={controls.settings.mode.disabled} hitSlop={autoPrView ? CHIP_SLOP.modeBesideAutoPr : CHIP_SLOP.mode} onPress={controls.settings.mode.open} style={dimmed}>
                {controls.settings.mode.bypass ? <ShieldAlert size={18} color={palette.muted} /> : <Shield size={18} color={palette.muted} />}
              </Pressable>
            </> : null}
          </ChipStrip>
          {dictation.available ? <IconButton label="Dictate" icon={<Mic size={20} color={palette.muted} />} disabled={!available || sending || isViewer} onPress={() => void beginDictation()} /> : null}
          {hasVoiceDuplex && canDrive ? (
            <Pressable
              testID="composer-voice-mode-button"
              accessibilityRole="button"
              accessibilityLabel={duplexVoice.snapshot.active ? "Voice mode active" : "Start voice mode"}
              accessibilityState={{ selected: duplexVoice.snapshot.active, disabled: !available || !connected || sending || isViewer }}
              disabled={!available || !connected || sending || isViewer}
              hitSlop={6}
              onPress={toggleVoiceMode}
              style={[
                duplexVoice.snapshot.active ? styles.voiceLivePill : styles.voiceToggleBtn,
                {
                  backgroundColor: duplexVoice.snapshot.active ? palette.accent : palette.card,
                  borderColor: duplexVoice.snapshot.active ? palette.accent : palette.border,
                  opacity: !available || !connected || sending || isViewer ? 0.4 : 1,
                },
              ]}
            >
              <AudioLines size={duplexVoice.snapshot.active ? 15 : 17} color={duplexVoice.snapshot.active ? palette.accentInk : palette.ink} />
              {duplexVoice.snapshot.active ? (
                <Text style={[styles.voiceLiveText, { color: palette.accentInk }]}>Live</Text>
              ) : null}
            </Pressable>
          ) : null}
          {action}
        </View>}
      </Glass>
      <AutoPrSheet visible={autoPrOpen} view={autoPr.view} busy={autoPr.busy} error={autoPr.error} canChange={connected && !isViewer} onChange={(set) => void autoPr.choose(set)} onClose={() => setAutoPrOpen(false)} />
      {hasComposerExtras ? (
        <>
          <SnippetPickerSheet
            visible={snippetsOpen}
            snippets={snippetsCtrl.snippets}
            canEdit={snippetsCtrl.canEdit}
            loading={snippetsCtrl.loading}
            busy={snippetsCtrl.busy}
            error={snippetsCtrl.error}
            currentDraft={draft}
            onClose={() => setSnippetsOpen(false)}
            onSelect={(snippet) => handleSelectSnippet(snippet, null)}
            onSave={(input) => snippetsCtrl.save(input)}
            onDelete={(id) => snippetsCtrl.remove(id)}
          />
          <SnippetVariablesSheet
            snippet={pendingVarSnippet?.snippet ?? null}
            onClose={() => setPendingVarSnippet(null)}
            onInsert={(interpolated) => insertSnippetBody(interpolated, pendingVarSnippet?.trigger ?? null)}
          />
        </>
      ) : null}
    </View>;
  }}</SessionControls>;
});

/**
 * The slim line above the conversation (#983), shown only when something has
 * really failed: the phone has not reached the Mac for 15 seconds, the Mac
 * disconnected this phone, or a read failed while connected. The subtitle
 * shows the connection state, and what this phone saved stays
 * on screen throughout. No address and no transport message is ever shown.
 */
function transcriptNotice({ state, connected, available, loadError, saved, machine, retry, reconnect }: {
  state: ConnectionState; connected: boolean; available: boolean; loadError: { cause: unknown } | null; saved: boolean; machine: string; retry(): void; reconnect(): void;
}): TranscriptNotice | null {
  // The page above already says this conversation is gone from the Mac.
  if (!available) return null;
  const shown = saved ? "Showing saved messages." : "Messages show once it connects.";
  // Reconnecting would only ask for the same read again.
  if (loadError?.cause instanceof TranscriptHaltedError) return { text: loadError.cause.message, action: "Try again", onPress: retry };
  if (state === "held") return { text: `${connectionWords("held")}. ${shown}`, action: "Reconnect", onPress: reconnect };
  if (state === "waiting") return { text: `Can’t reach ${machine}. ${shown}`, action: "Try again", onPress: retry };
  if (!connected || !loadError) return null;
  const text = isTransportError(loadError.cause) ? `Couldn’t load new messages from ${machine}.` : screenMessage(loadError.cause, "Could not load the transcript.");
  return { text, action: "Try again", onPress: retry };
}

function base64Size(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(value.length * 3 / 4) - padding);
}

const NoteCard = memo(function NoteCard({
  note,
  first,
  canDrive = false,
  connected = false,
  promoting = false,
  onPromote,
}: {
  note: ChatNote;
  first: boolean;
  canDrive?: boolean;
  connected?: boolean;
  promoting?: boolean;
  onPromote?(): void;
}) {
  const { palette } = useTheme();
  return (
    <Card style={styles.note}>
      {first ? (
        <View style={styles.noteHeaderRow}>
          <Text style={[styles.noteAuthor, { color: palette.accent }]}>
            {note.author.displayName ?? "Participant"} · note
          </Text>
          {canDrive && onPromote ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Promote to agent"
              disabled={!connected || promoting}
              onPress={onPromote}
              style={[
                styles.notePromoteButton,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  opacity: !connected || promoting ? 0.5 : 1,
                },
              ]}
            >
              <ArrowUpRight size={13} color={palette.accent} />
              <Text style={[styles.notePromoteText, { color: palette.ink }]}>
                {promoting ? "Promoting…" : "Promote to agent"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <LinkedText style={[styles.body, { color: palette.ink }]}>{note.body}</LinkedText>
    </Card>
  );
});

/** How much of the retained output is replayed at a time, so the history in it is seen as it scrolls by. */
const REPLAY_PIECE = 2048;

/** What a shell is typed with that a phone keyboard hides a page away. */
const TERMINAL_SYMBOLS = ["/", "-", "|", "~", ":", "*", "$"];

/** The keys a phone keyboard lacks, in the order a terminal user reaches for them. */
const TERMINAL_KEYS: { key: TerminalKey; label: string; name: string }[] = [
  { key: "escape", label: "esc", name: "Escape" }, { key: "tab", label: "tab", name: "Tab" },
  { key: "up", label: "↑", name: "Up" }, { key: "down", label: "↓", name: "Down" }, { key: "left", label: "←", name: "Left" }, { key: "right", label: "→", name: "Right" },
  { key: "enter", label: "⏎", name: "Enter" },
];

/**
 * The tab's terminal, as on the desktop: the agent's own screen, emulated
 * here from the pane's output at the pane's size, and typing that holds the
 * tab's driver lease (the desktop cannot type into it meanwhile) until this
 * view goes away. Opening it starts the tab's agent in its terminal, and moves
 * a native Codex tab to Codex's own terminal for good, as the desktop does.
 */
function TerminalPane({
  hostId,
  sessionId,
  tabId,
  connected,
  state,
  isStandaloneShell = false,
  shellTab = null,
  hasShellTerminals = false,
  deviceScope = null,
  onResizePty,
}: {
  hostId: string;
  sessionId: string;
  tabId: string;
  connected: boolean;
  state: ConnectionState;
  isStandaloneShell?: boolean;
  shellTab?: ShellTerminalTab | null;
  hasShellTerminals?: boolean;
  deviceScope?: DeviceScope | null;
  onResizePty?(cols: number, rows: number, options?: { allowSharedResize?: boolean }): Promise<void>;
}) {
  const app = useApp();
  const words = useHostWords();
  const endedText = `${words.The} ended the terminal view.`;
  const { palette } = useTheme();
  const stateKey = conversationKey(hostId, sessionId, tabId);
  const [mode, setMode] = useConversationState<"direct" | "buffered">(`${stateKey}:mode`, "direct");
  const [input, setInput] = useConversationState(`${stateKey}:input`, "");
  const [rows, setRows] = useState<ScreenRow[]>([]);
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const composerBottomInset = Math.max(insets.bottom, tabBarInset);
  const keyboardShown = useKeyboardShown();
  const [opening, setOpening] = useState(!isStandaloneShell);
  const [problem, setProblem] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [control, setControl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [nativeFailed, setNativeFailed] = useState(false);
  const [allowSharedResize, setAllowSharedResize] = useState(false);
  const [hostSize, setHostSize] = useState<TerminalSize | null>(() => (shellTab ? { cols: shellTab.cols, rows: shellTab.rows } : null));
  const isViewer = deviceScope === "viewer";
  const canDrive = deviceScope === "driver";
  const showWidthBar = hasShellTerminals || isStandaloneShell;
  const canResize = canResizeTerminalTab({
    isStandaloneShell,
    supported: hasShellTerminals,
    canDrive,
    allowSharedResize,
  });
  const viewportResize = useTerminalViewportResize({
    initialMode: isStandaloneShell ? "fit-phone" : "desktop-width",
    glyph: { fontSize: 12 },
    hostSize,
    canResize: Boolean(canResize && connected && !opening && !problem && onResizePty),
    onResize: async (size) => {
      if (!onResizePty) return;
      await onResizePty(size.cols, size.rows, { allowSharedResize: !isStandaloneShell && allowSharedResize });
    },
  });
  const NativeSurface = useMemo(() => (nativeFailed ? null : resolveNativeTerminalSurface()), [nativeFailed]);
  const nativeSurfaceRef = useRef(NativeSurface);
  nativeSurfaceRef.current = NativeSurface;
  const nativeViewRef = useRef<TxTerminalViewHandle | null>(null);
  const screen = useRef<TerminalRuntimeSession | null>(null);
  const historyRef = useRef<ScreenHistory>(new ScreenHistory());
  const request = useMemo(() => ({ api: app.api, connection: app.connection, connected, sessionId, tabId, attempt, isStandaloneShell, isViewer }), [app.api, app.connection, connected, sessionId, tabId, attempt, isStandaloneShell, isViewer]);
  const [previousRequest, setPreviousRequest] = useState(request);
  if (previousRequest !== request) {
    setPreviousRequest(request);
    if (connected) {
      setOpening(!isStandaloneShell && !isViewer);
      setProblem(null);
    }
  }

  useEffect(() => {
    if (shellTab) {
      setHostSize({ cols: shellTab.cols, rows: shellTab.rows });
    }
  }, [shellTab?.cols, shellTab?.rows]);

  useEffect(() => {
    if (NativeSurface || !screen.current) return;
    const current = screen.current;
    setRows([...historyRef.current.rows, ...(current.hasHistory() ? current.lines() : current.viewport())]);
  }, [NativeSurface]);

  useEffect(() => {
    if (!connected) return;
    let active = true;
    let unsubscribe = () => {};
    let frame: ReturnType<typeof setTimeout> | null = null;
    // Output is parsed in order, and drawn at most every 50 ms however fast it comes.
    let parsed = Promise.resolve();
    // A program that redraws its screen in place (Claude Code) leaves the terminal no history: the phone keeps it.
    historyRef.current = new ScreenHistory();
    const draw = () => {
      if (!frame) frame = setTimeout(() => {
        frame = null;
        const current = screen.current;
        if (active && current && (!nativeSurfaceRef.current || current.backend !== "libghostty-vt")) {
          setRows([...historyRef.current.rows, ...(current.hasHistory() ? current.lines() : current.viewport())]);
        }
      }, 50);
    };
    /** Output parsed, then the screen looked at, so what moved off its top is kept. */
    // Only a normal screen with no history of its own: a terminal's own scrollback, or a full-screen program's moves, are not kept twice.
    const feed = (text: string, reset = false) => apply(async (current) => {
      await current.writeOutput(text, reset);
      if (!current.modes().alternate && !current.hasHistory()) historyRef.current.observe(current.viewport());
    });
    const apply = (step: (current: TerminalRuntimeSession) => void | Promise<void>) => {
      parsed = parsed.then(async () => { if (active && screen.current) await step(screen.current); }).then(draw, draw);
    };
    const ended = app.connection.onEvent((message) => {
      if (active && message.method === "terminal.closed") setProblem((message.params as { message?: string } | null)?.message ?? endedText);
    });
    const attachSubscription = () => {
      unsubscribe = app.api.subscribeTerminal(sessionId, tabId, (packet) => {
        if (!active) return;
        if (packet.type === "error") setProblem(packet.message ?? endedText);
        else if (packet.type === "scrollback") {
          // A new subscription (also after a reconnect) starts from the retained output.
          screen.current?.dispose();
          const cols = packet.cols ?? shellTab?.cols ?? 80;
          const rowsCount = packet.rows ?? shellTab?.rows ?? 24;
          setHostSize({ cols, rows: rowsCount });
          const mountedNativeView = nativeSurfaceRef.current ? nativeViewRef.current : null;
          screen.current = createTerminalRuntimeSession({
            cols,
            rows: rowsCount,
            nativeModule: mountedNativeView ? getActiveNativeTerminalModule() : null,
            nativeView: mountedNativeView,
            onNativeError: () => { if (active) setNativeFailed(true); },
          });
          historyRef.current = new ScreenHistory();
          setProblem(null);
          // Replay retained output without redundant 2 KB chunking, duplicate viewport extractions,
          // or ScreenHistory scans on alternate screens and xterm-backed scrollback.
          const retained = packet.serialized ?? "";
          apply((current) =>
            replayTerminalScrollback(current, retained, historyRef.current, {
              useNativeDirect: Boolean(nativeSurfaceRef.current && current.backend === "libghostty-vt"),
              replayPiece: REPLAY_PIECE,
              isActive: () => active,
            }),
          );
        } else if (packet.type === "resized" && packet.cols && packet.rows) {
          setHostSize({ cols: packet.cols, rows: packet.rows });
          apply((current) => current.resize(packet.cols!, packet.rows!));
        } else if (packet.type === "data" && packet.chunk) feed(packet.chunk);
      });
    };

    // Standalone shell PTYs are already spawned; Viewer devices subscribe read-only without calling `terminal.open` (driver-only).
    if (isStandaloneShell || isViewer) {
      setOpening(false);
      attachSubscription();
    } else {
      void app.api.openTerminal(sessionId, tabId).then((opened) => {
        if (!active) return;
        setOpening(false);
        if (!opened.opened) { setProblem(opened.message); return; }
        attachSubscription();
      // The connection's own failure is the connection state's to say; the Mac's refusal is said as it is.
      }, (cause: unknown) => { if (active) { setOpening(false); setProblem(isTransportError(cause) ? null : screenMessage(cause, endedText)); } });
    }
    return () => { active = false; if (frame) clearTimeout(frame); ended(); unsubscribe(); screen.current?.dispose(); screen.current = null; };
  }, [app.api, app.connection, connected, sessionId, tabId, attempt, isStandaloneShell, isViewer]);

  useEffect(() => () => { if (!isViewer) void app.api.releaseInput(sessionId, tabId); }, [app.api, sessionId, tabId, isViewer]);

  const modes = () => screen.current?.modes() ?? { bracketedPaste: false, applicationCursorKeys: false, mouse: false, alternate: false };
  const live = connected && !opening && !problem;
  const interactive = live && !isViewer && (!isStandaloneShell || shellTab?.running !== false);
  const write = async (text: string) => {
    if (!interactive || !text) return false;
    try {
      const result = await app.api.queueInput(sessionId, tabId, text);
      setRefusal(result.accepted ? null : result.message);
      return result.accepted;
    } catch (cause) {
      setRefusal(screenMessage(cause, "Could not send input to the terminal."));
      return false;
    }
  };
  /** What was typed in direct mode: a character, or with sticky Ctrl/Alt held its encoded sequence. */
  const typed = (text: string) => {
    if (!interactive) return;
    const encoded = encodeTerminalTypedInput(text, { ctrl: control, alt });
    if (encoded.consumedModifiers) {
      if (control) setControl(false);
      if (alt) setAlt(false);
    }
    void write(encoded.data);
  };
  const pressKey = (id: TerminalKey) => {
    if (!interactive) return;
    const encoded = encodeTerminalKeyInput(id, modes(), { ctrl: control, alt });
    if (control) setControl(false);
    if (alt) setAlt(false);
    void write(encoded);
  };

  const offline = connectionWords(state === "connected" ? "connecting" : state, words) ?? "Connecting…";
  const status = !connected ? offline : opening ? "Opening…" : problem ? "Unavailable" : isViewer ? "Read-only" : refusal ? "Refused" : (isStandaloneShell && shellTab && !shellTab.running) ? `Exited${typeof shellTab.exitCode === "number" ? ` (${shellTab.exitCode})` : ""}` : "Live";
  const statusDetail = !connected ? `${offline} · what you type is kept` : opening ? "Opening the terminal…" : problem ? "The terminal isn't available" : isViewer ? "View-only terminal" : refusal ? "Input refused" : `Live · typing here pauses typing on ${words.the}`;
  // Enter is the key most pressed: the big button at the thumb. Writing first, it sends the text and then Enter.
  const enter = () => {
    if (!interactive) return;
    if (mode === "buffered" && input) return void write(encodeTerminalBufferedInput(input, modes()) + keySequence("enter", modes())).then((accepted) => { if (accepted) setInput(""); });
    void write(keySequence("enter", modes()));
  };
  const sendsText = mode === "buffered" && input.length > 0;
  const reversedRows = useMemo(() => [...rows].reverse(), [rows]);
  return <KeyboardAvoidingView style={styles.flex} behavior={keyboardAvoidingBehavior()}>
    {showWidthBar ? (
      <TerminalWidthBar
        mode={viewportResize.mode}
        onModeChange={viewportResize.setMode}
        size={viewportResize.appliedSize ?? viewportResize.targetSize ?? hostSize}
        resizing={viewportResize.resizing}
        canDrive={canDrive}
        canResize={canResize}
        isStandaloneShell={isStandaloneShell}
        allowSharedResize={allowSharedResize}
        onToggleAllowSharedResize={() => setAllowSharedResize((prev) => !prev)}
        error={viewportResize.error}
      />
    ) : null}
    {/* The agent's screen, edge to edge on the terminal's own black, with how the link is doing in a corner. */}
    <View
      onLayout={({ nativeEvent }) => {
        if (showWidthBar) {
          viewportResize.setViewport({
            width: nativeEvent.layout.width,
            height: nativeEvent.layout.height,
            paddingX: 22,
            paddingY: 26,
          });
        }
      }}
      style={[styles.flex, { backgroundColor: palette.terminal }]}
    >
      {/* Native libghostty-vt surface when linked; falls back to headless xterm + FlatList otherwise. */}
      {NativeSurface ? (
        <NativeSurface
          ref={nativeViewRef}
          terminalKey={stateKey}
          fontSize={12}
          fontFamily={Platform.select({ ios: "Menlo", default: "monospace" })}
          readOnly={!interactive}
          autoFocus={false}
          backgroundColor={palette.terminal}
          foregroundColor={TERMINAL_FOREGROUND}
          onInput={({ nativeEvent }) => {
            const data = nativeEvent?.data;
            if (!data || !interactive) return;
            if (mode === "direct") typed(data);
            else setInput((current) => current + data);
          }}
          onPaste={({ nativeEvent }) => {
            const text = nativeEvent?.text;
            if (!text || !interactive) return;
            if (mode === "direct") void write(encodeTerminalBufferedInput(text, modes()));
            else setInput((current) => current + text);
          }}
          style={styles.flex}
        />
      ) : (
        <FlatList inverted data={reversedRows} keyExtractor={keyOfTerminalRow} renderItem={renderTerminalRow} contentContainerStyle={styles.terminalOutput} />
      )}
      <View accessibilityLabel={statusDetail} style={[styles.terminalStatus, { backgroundColor: `${palette.page}cc`, borderColor: palette.border }]}>
        <StatusDot color={interactive && !refusal ? palette.success : palette.warning} />
        <Text style={[styles.terminalStatusText, { color: palette.muted }]}>{status}</Text>
      </View>
      {problem ? <Card style={[styles.notice, styles.terminalProblem]}><Text style={[styles.noticeTitle, { color: palette.ink }]}>The terminal isn&apos;t available</Text><Text style={[styles.noticeDetail, { color: palette.muted }]}>{problem}</Text><Button label="Try again" kind="secondary" disabled={!connected} onPress={() => setAttempt((n) => n + 1)} style={styles.resend} /></Card> : null}
    </View>
    {refusal ? <Text style={[styles.terminalRefusal, { color: palette.danger }]}>{refusal}</Text> : null}
    {!isViewer ? (
      <>
        {/* The keys a phone keyboard lacks, and the symbols a shell wants most, a thumb's reach above the keyboard. */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" style={styles.terminalKeysBar} contentContainerStyle={styles.terminalKeys}>
          <KeyCap label="ctrl" name="Control" live={interactive} selected={control} onPress={() => setControl((held) => !held)} />
          <KeyCap label="alt" name="Alt" live={interactive} selected={alt} onPress={() => setAlt((held) => !held)} />
          {TERMINAL_KEYS.filter(({ key: id }) => id !== "enter").map(({ key: id, label, name }) => <KeyCap key={name} label={label} name={name} live={interactive} onPress={() => pressKey(id)} />)}
          {TERMINAL_SYMBOLS.map((symbol) => <KeyCap key={symbol} label={symbol} name={`Type ${symbol}`} live={interactive} onPress={() => typed(symbol)} />)}
        </ScrollView>
        {/* Clear of the home indicator, until the keyboard covers it. */}
        <View style={[styles.terminalInputBar, { paddingBottom: (keyboardShown ? 0 : composerBottomInset) + 8 }]}>
          <Glass style={styles.terminalInputGlass}>
            <TextInput value={input} editable={interactive} onChangeText={(value) => { if (mode === "direct" && interactive) { const addition = value.startsWith(input) ? value.slice(input.length) : value; setInput(""); typed(addition); } else setInput(value); }} onKeyPress={({ nativeEvent }) => { if (mode === "direct" && interactive && nativeEvent.key === "Backspace" && input.length === 0) void write(keySequence("backspace", modes())); }} onSubmitEditing={() => { if (mode === "direct") void write(keySequence("enter", modes())); }} multiline={mode === "buffered"} autoCapitalize="none" autoCorrect={false} spellCheck={false} smartInsertDelete={false} autoComplete="off" placeholder={mode === "direct" ? "Type to the terminal" : "Write, then send"} placeholderTextColor={palette.faint} style={[styles.terminalInput, { color: palette.ink }]} />
            {/* Typing straight in, or writing first and sending it whole: one tap between them. */}
            <Pressable accessibilityRole="button" accessibilityLabel={mode === "direct" ? "Buffered" : "Direct"} accessibilityHint={mode === "direct" ? "Write first, then send it whole" : "Type straight into the terminal"} hitSlop={6} onPress={() => setMode(mode === "direct" ? "buffered" : "direct")} style={[styles.terminalMode, { backgroundColor: mode === "buffered" ? palette.selected : "transparent" }]}>
              {mode === "direct" ? <KeyboardIcon size={19} color={palette.muted} /> : <TextCursorInput size={19} color={palette.ink} />}
            </Pressable>
          </Glass>
          <Pressable accessibilityRole="button" accessibilityLabel={sendsText ? "Send terminal input" : "Enter"} disabled={!interactive} onPress={enter} style={({ pressed }) => [styles.terminalEnter, { backgroundColor: palette.ink, opacity: !interactive ? 0.35 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] }]}>
            {sendsText ? <ArrowUp size={22} color={palette.page} strokeWidth={2.6} /> : <CornerDownLeft size={22} color={palette.page} strokeWidth={2.4} />}
          </Pressable>
        </View>
      </>
    ) : null}
  </KeyboardAvoidingView>;
}

/** A key the phone keyboard lacks, in the row above it; `selected` for one held, as ctrl is. */
function KeyCap({ label, name, live, selected = false, onPress }: { label: string; name: string; live: boolean; selected?: boolean; onPress(): void }) {
  const { palette } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={name} accessibilityState={selected ? { selected } : undefined} disabled={!live} onPress={onPress} style={({ pressed }) => [styles.terminalKey, { backgroundColor: selected ? palette.ink : pressed ? palette.selected : palette.raised, opacity: live ? 1 : 0.4 }]}>
    <Text style={[styles.terminalKeyText, { color: selected ? palette.page : palette.ink }]}>{label}</Text>
  </Pressable>;
}

const TerminalLine = memo(function TerminalLine({ row }: { row: ScreenRow }) {
  // Dim is the colour at 60%: nested text takes a colour, not an opacity.
  return <Text selectable style={[styles.terminalText, { color: TERMINAL_FOREGROUND }]}>{row.spans.map((span, index) => <Text key={index} style={{
    color: span.dim ? `${span.fg ?? TERMINAL_FOREGROUND}99` : span.fg, backgroundColor: span.bg, fontWeight: span.bold ? "700" : undefined,
    fontStyle: span.italic ? "italic" : undefined, textDecorationLine: span.underline ? "underline" : undefined,
  }}>{span.text}</Text>)}</Text>;
});

const styles = StyleSheet.create({
  transcriptRows: { gap: 0 },
  page: { flex: 1 },
  flex: { flex: 1 },
  center: { flex: 1, justifyContent: "center" },
  turn: { gap: 11 },
  promptBubble: { alignSelf: "flex-end", maxWidth: "88%", borderRadius: 18, borderBottomRightRadius: 8, paddingHorizontal: 14, paddingVertical: 11 },
  work: { gap: 10, paddingHorizontal: 3 },
  body: { ...typography.body },
  reasoning: { fontSize: 13, fontStyle: "italic", lineHeight: 19 },
  tool: { minHeight: 38, borderRadius: 10, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 11, paddingVertical: 8 },
  toolText: { flex: 1, ...typography.body },
  note: { padding: 13, gap: 6 },
  noteHeaderRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  noteAuthor: { ...typography.support, fontWeight: "600" },
  notePromoteButton: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  notePromoteText: { ...typography.support, fontWeight: "600" },
  notesStrip: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  notesPill: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  notesPillText: { ...typography.support, fontWeight: "600" },
  notesInlineError: { flex: 1, ...typography.support },
  embeddedPick: { minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderRadius: 10 },
  embeddedText: { ...typography.body, fontWeight: "600" },
  embeddedMenu: { width: 36, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  fastChip: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 26, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8, paddingVertical: 2 },
  fastChipText: { ...typography.support, fontWeight: "600" },
  permission: { padding: 15, gap: 7, marginTop: 10 },
  permissionLabel: { ...typography.support, fontWeight: "600" },
  permissionActions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  permissionAction: { minHeight: 40, flexGrow: 1 },
  permissionHint: { ...typography.support },
  cardTitle: { fontSize: 16, fontWeight: "600" },
  monoSmall: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, lineHeight: 17 },
  composer: { paddingHorizontal: 12, paddingTop: 10, gap: 8 },
  dock: { position: "absolute", left: 0, right: 0, bottom: 0 },
  inputGlass: { borderRadius: 18, borderCurve: "continuous", paddingHorizontal: 14, paddingTop: 12, paddingBottom: 10, gap: 12 },
  icon: { minWidth: 28, height: 32, alignItems: "center", justifyContent: "center" },
  model: { flexDirection: "row", alignItems: "center", gap: 5 },
  modelText: { ...typography.body, fontWeight: "600" },
  effortText: { ...typography.body },
  noteBanner: { flexDirection: "row", alignItems: "center", gap: 7 },
  noteBannerText: { flex: 1, ...typography.support },
  toolbar: { flexDirection: "row", alignItems: "center", gap: 12 },
  sendFeedback: { flex: 1, ...typography.body },
  feedbackLine: { flexDirection: "row", alignItems: "center", gap: 9 },
  feedbackCard: { flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 8 },
  resend: { minHeight: 44, paddingHorizontal: 12 },
  notice: { padding: 15, gap: 8 },
  noticeTitle: { ...typography.body, fontWeight: "600" },
  noticeDetail: { ...typography.support },
  // As the design's banner: one row, an icon, the words, and the one action.
  noticeLine: { flexDirection: "row", alignItems: "center", gap: 10, borderRadius: 14, paddingVertical: 10, paddingHorizontal: 12, marginHorizontal: 12, marginTop: 8 },
  noticeText: { flex: 1, ...typography.body },
  noticeAction: { minHeight: 44, paddingHorizontal: 12 },
  dimmed: { opacity: 0.45 },
  attachments: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 6 },
  attachment: { width: 58, height: 58 },
  attachmentImage: { width: 58, height: 58, borderRadius: 12 },
  fileAttachment: { alignItems: "center", justifyContent: "center", padding: 5, gap: 2 },
  fileAttachmentName: { width: 48, ...typography.support, textAlign: "center" },
  removeAttachment: { position: "absolute", right: -4, top: -4, width: 22, height: 22, borderRadius: 11, backgroundColor: "#252525dd", alignItems: "center", justifyContent: "center" },
  removeUnsent: { alignSelf: "flex-end", paddingVertical: 4 },
  removeUnsentText: { ...typography.body },
  attachmentError: { ...typography.body },
  uploadList: { gap: 6, marginBottom: 6 },
  uploadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  uploadIconBox: {
    width: 34,
    height: 34,
    borderRadius: 8,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  uploadThumb: { width: "100%", height: "100%" },
  uploadName: { ...typography.body, fontWeight: "600" },
  uploadMeta: { ...typography.support, marginTop: 1, fontVariant: ["tabular-nums"] },
  uploadTrack: { height: 4, borderRadius: 2, marginTop: 5, overflow: "hidden" },
  uploadFill: { height: "100%", borderRadius: 2 },
  uploadActionBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  disabled: { opacity: 0.4 },
  composeInput: { minHeight: 22, maxHeight: 150, padding: 0, fontSize: 16, lineHeight: 21 },
  voiceToggleBtn: { width: 32, height: 32, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  voiceLivePill: { minHeight: 32, paddingHorizontal: 10, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, flexDirection: "row", alignItems: "center", gap: 5 },
  voiceLiveText: { ...typography.support, fontWeight: "600" },
  send: { width: 32, height: 32, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  detail: { ...typography.support, marginTop: 2 },
  terminalOutput: { paddingHorizontal: 11, paddingVertical: 13 },
  terminalText: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, lineHeight: 17 },
  terminalStatus: { position: "absolute", top: 10, right: 12, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 26, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, borderWidth: StyleSheet.hairlineWidth },
  terminalStatusText: { ...typography.support, fontWeight: "500" },
  terminalProblem: { position: "absolute", left: 16, right: 16, top: 48 },
  terminalRefusal: { ...typography.support, paddingHorizontal: 16, paddingTop: 6 },
  terminalKeysBar: { flexGrow: 0 },
  terminalKeys: { gap: 6, paddingHorizontal: 10, paddingTop: 8 },
  terminalKey: { minWidth: 44, minHeight: 44, borderRadius: 10, alignItems: "center", justifyContent: "center", paddingHorizontal: 10, paddingVertical: 8 },
  terminalKeyText: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 14 },
  terminalInputBar: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 10, paddingTop: 8 },
  terminalInputGlass: { flex: 1, flexDirection: "row", alignItems: "flex-end", gap: 4, minHeight: 52, borderRadius: 18, paddingLeft: 6, paddingRight: 5, paddingVertical: 5 },
  terminalMode: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center" },
  terminalEnter: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  terminalInput: { flex: 1, minHeight: 42, maxHeight: 110, paddingHorizontal: 10, paddingTop: 11, paddingBottom: 9, fontSize: 15, fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }) },
});
