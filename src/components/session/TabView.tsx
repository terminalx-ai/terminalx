import { AnswerTab, answeredTo, clearSupersededAnswer, giveAnswer, requestKey } from "@/lib/requestAnswers";
import { basename } from "@/lib/paths";
import { tabLinkFor } from "@/lib/tabDeepLink";
import { localCommands } from "@/lib/localCommands";
import { buildCreatePrPrompt } from "@/lib/gitPrompts";
import { useSharedPromptsFor, withActionPrompt } from "@/lib/sharedSetups";
import { useTabRead } from "@/lib/useTabRead";
import { HeldQueueTray } from "@/components/chat/HeldQueueTray";
import { followUpRoute, heldQueueFrom, heldQueueFromFollowUps, type HeldQueueChange } from "@/lib/heldQueue";
import { noteTabHeldCount } from "@/lib/idleUpdate";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { draftAiEditor, localAiEditor, remoteAiEditor } from "@/lib/aiEdit";
import { cancelRemoteSideQuestion, cancelSideQuestion, createRemoteSideQuestionResponder, createSideQuestionResponder } from "@/lib/sideQuestion";
import { cancelSideQuestionThread } from "@/lib/sideQuestions";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { agent as agentApi, errorMessage, experimental, fs, pty, type FileInput, type ImageInput, type ResetBoundary, type ResetChatPreview } from "@/lib/api";
import { noteComposerTyping } from "@/lib/typingNote";
import { applyEvent, getTabLog, lastSeq, loadAllOlderTabEvents, loadOlderTabEvents, loadTab, respondPermissionOnce, retryLoadTab, useTabLogCommitted, useTabLogProgressPast, useTabLogStream, type PermissionAnswerOutcome } from "@/lib/agentEvents";
import { trackSend } from "@/lib/trackSend";
import { buildTranscript, cutOffByRestart, lateAnswer, type Transcript } from "@/lib/transcript";
import type { OutboxEntry } from "@/lib/cloudAgentApi";
import type { HeldFollowUpInfo } from "@terminalx/portable/workspace";
import { writeRemoteFile } from "@terminalx/portable/workspaceFiles";
import { useConversationView } from "@/lib/conversationView";
import { cancelComposerSend, clearComposerSendError, composerSendScope, dismissComposerSendNotice, hasArrived, returnToDraft, useComposerSend } from "@/lib/composerSends";
import { appendToDraftAndFocus, getDraft, notifyDraftInjected, setDraft, useDraft } from "@/lib/drafts";
import { runTerminalOpen, showError } from "@/lib/errorToasts";
import { useSessionIsGit } from "@/lib/quickChats";
import { hasEscapeOverlay, useShortcut, useShortcutKeycaps } from "@/lib/hotkeys";
import { confirmInApp } from "@/lib/confirm";
import { changeRange, useChanges } from "@/lib/changes";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { localSessionBackend, RESEND_ATTACHMENTS, terminalViewOf, type HandoffActions, type SessionBackend } from "@/lib/sessionBackend";
import { applyLiveTab, closeCloudAgentTab, cloudTabMovedOn, syncLiveTabs } from "@/lib/cloudAgents";
import { machineAgentScope } from "@/lib/machineCatalog";
import { CloudOutbox, SignInNotice, commandError as cloudCommandError, useCloudSignInAction } from "@/components/cloud/CloudAgents";
import { openCloudAntigravitySignInDialog } from "@/components/cloud/CloudAntigravitySignInDialog";
import { CloudPendingMessages, usePendingCloudMessages } from "@/components/cloud/CloudPendingMessages";
import { cloudAgentLabel } from "@/lib/cloudRowState";
import { CloudAgentTerminal } from "@/components/cloud/CloudAgentTerminal";
import { LeaseBar, NotesPanel, useNowUntil } from "@/components/cloud/CloudCollab";
import { SETTINGS_IGNORED_REASON, SETTINGS_LOCKED_REASON, SETTINGS_WITH_NEXT_MESSAGE, TERMINAL_APPROVAL_REASON, presenceTyping, tabGate, useCollab } from "@/lib/cloudCollab";
import { usePeople } from "@/lib/cloudPeople";
import { Chat } from "@/components/chat/Chat";
import { EarlierConversation } from "@/components/chat/EarlierConversation";
import { ForkedFromLine, useParentChat } from "@/components/chat/ForkedFromLine";
import { ATTACHMENT_ONLY_MESSAGE, continuationPrompt, parseContinuationPrompt, replaceUserMessage, withUserMessage, type ContextMode, type Launched } from "@/lib/continuation";
import { holdHandoff, pendingHandoff, releaseHandoff, usePendingHandoff } from "@/lib/pendingHandoffs";
import { FirstMessage } from "@/components/chat/FirstMessage";
import { hasTextPreview, textSnippet, TEXT_PREVIEW_BYTES } from "@/components/chat/AttachmentPreview";
import type { EditablePromptFile } from "@/components/chat/MessageActions";
import { useAttachmentDraft, type Attachment } from "@/components/chat/useImageAttachments";
import { carryAttachments } from "@/lib/attachmentHandover";
import { countLines, isPastedTextFileName, longPasteLabel } from "@/lib/smartPaste";
import { Composer, type Handoff } from "@/components/chat/Composer";
import type { TurnTrackMode } from "@/components/chat/TurnTrackPill";
import { McpStatusControl } from "@/components/chat/mcp/McpStatusControl";
import { terminalViewSlashCommand, type AppSlashCommandName } from "@/components/chat/slashCommands";
import { LinkDirectoryDialog } from "@/components/chat/LinkDirectoryDialog";
import { getFavourites, type ModelSwitchRequest } from "@/lib/favourites";
import { sayNoFavourite, useFavouriteModelShortcuts } from "@/lib/favouriteShortcuts";
import { isLateQuestionPutAway, lateQuestionKey, putLateQuestionAway } from "@/lib/lateQuestions";
import {
  buildUnifiedModelChoices,
  getModelLoadoutSlot,
  providerDisplayName,
  type LoadoutSlotIndex,
} from "@/lib/modelLoadouts";
import { CrossAgentSwitchDialog } from "./CrossAgentSwitchDialog";
import { files as filesApi } from "@/lib/api";
import { KbdGroup } from "@/components/ui/tooltip";
import { AlsoSendsTo } from "@/components/bots/BotChatApps";
import { BOT_SUPPORTED_HARNESSES } from "@/components/bots/BotAgentPicker";
import { BotChatCheckinFooter } from "@/components/bots/BotCheckinLine";
import { actingBotOf } from "@/lib/botChats";

const BOT_PICKABLE_PROVIDERS: readonly string[] = [...BOT_SUPPORTED_HARNESSES];
import { goalCommand, goalCommandProblem } from "@/lib/goalCommand";
import { parseSwarmCommand } from "@/lib/swarmCommand";
import { sentMessages } from "@/components/chat/useComposerHistory";
import { TerminalView } from "@/components/terminal/TerminalView";
import { Button } from "@/components/ui/button";
import { failureOf } from "@/components/chat/TurnBlock";
import { QuestionCard, TerminalPromptCard } from "@/components/chat/AskCards";
import { terminalPromptError } from "@/lib/terminalPrompt";
import { History, MessageSquare, Play, X } from "@/icons";
import { forkNotice, showForkError, showForkSuccess } from "@/lib/forkNotices";
import { AgentMark } from "@/components/AgentMark";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { openTerminal, selectSessionTab, useTerminals } from "@/lib/terminal";
import { cn } from "@/lib/cn";
import { claudeRootModeHint } from "@/lib/machineListen";
import { MachineMessage } from "@/components/machines/MachineMessage";
import { cancelTerminalView, clearTabViewError, enterTerminalView, forgetTabView, isPtyFirst, leaveTerminalView, startTabAgent, useTabViews } from "@/lib/tabViews";
import { byHandLock, isByHand, isTerminalTab, resumable, tabPaneId, tabViewIn, type Resumable } from "@/lib/tabFront";
import { addTab, removeTab, useSessionSelector } from "@/lib/sessions";
import { withAutoPr } from "@/lib/autoPr";
import { SessionAutoPrMenu } from "@/components/chat/AutoPrMenu";
import { SessionPipelineAttentionBanner } from "@/components/chat/PipelineAttentionBanner";
import { checkoutRefusalNotice, classifyRecovery, CONTINUE_PROMPT, isContextLimitError, isInvalidRequestError, requestRefusalNotice, RECOVERY_MESSAGES, RECOVERY_PROMPT, unsupportedCommandNotice } from "@/lib/recovery";
import { actionReports, inputOf, RecoveryReports, reporterFor, useExposure, type RecoveryAction, type Surface } from "@/lib/recoveryReports";
import { contextMaxForUsage, type FileRef, type ImageRef, type RecoveryKind } from "@/types/events";
import { RecoveryBanner } from "./RecoveryBanner";
import { otherCodeNotice } from "@/lib/recovery";
import { CutOffTurnNotice, GoesOnSoonNotice } from "./CutOffTurnNotice";
import { ProgressLine } from "@/components/chat/ProgressLine";
import { offersContinue } from "@terminalx/portable/progress";
import { useSessionProgress } from "@/lib/sessionProgress";
import { noteSecretApproved } from "@/lib/secretApprovals";
import { CodexProjectNotice } from "./CodexProjectNotice";
import { UnsavedChatNotice } from "./UnsavedChatNotice";
import { isAutoResumePending, timerCard, useGoesOnSoon, useRemoteSessionAutoResume, useSessionAutoResume, type AutoResumeControls } from "@/lib/sessionAutoResume";
import { switchTarget, useOrgLoginOwner, type OrgLimit } from "./OrgUsageLimitCard";
import { getAccount, useAccount } from "@/lib/account";
import { cloudSessionWebUrl } from "@/lib/cloudWorkspaceLinks";
import { phase2Ready } from "@/lib/phase2Readiness";
import { useNoticeDeferral } from "@/lib/noticeDeferral";
import { ResetChatDialog } from "./ResetChatDialog";
import { RemoteHandoffDialog, type RemoteHandoffPurpose } from "./RemoteHandoffDialog";
import { SaveSnippetDialog } from "@/components/chat/SaveSnippetDialog";
import type { EditMessageRequest, ResetTarget } from "@/components/chat/Chat";
import { ContinuationDialog } from "./ContinuationDialog";
import { ModelSelectionDialog } from "@/components/models/ModelSelectionDialog";
import { ContinueOnDeviceDialog } from "./ContinueOnDeviceDialog";
import { useSourceLockState, type HandoffSource } from "@/lib/crossDeviceHandoff";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import { connectedCloudClient, retainCloudConnection, waitCloudConnected } from "@/lib/cloudConnections";
import { getMachineConnections } from "@/lib/machineConnections";
import { otherAgent, secondOpinionPrompt } from "@/lib/agentHandoff";
import {
  baseLocalHarness,
  CLAUDE_CLOUD_HARNESS,
  cloudHarnessForLocal,
  isVendorCloudHarness,
  runtimeSupportsVendorCloud,
  vendorCloudSupportedOnHost,
} from "@/lib/vendorCloud";
import { EFFORT_LABEL, MODE_SET_IN_TERMINAL, modeLabel, modelLabel, pickerMode, useModels } from "@/lib/models";
import { openAgentHandoff, openLinkIssue, openWorkspaceDelete } from "@/lib/dialogs";
import { offersWorkspaceDelete, turnLive, useWorkspaceDisposition, type RemovableWorkspace } from "@/lib/workspaceRemoval";
import { fallbackCloudHarnesses, useCloudAntigravityStatus, usePickerModels, useRuntimeModelsState } from "@/lib/cloudModels";
import { TAB_STATUS_LABEL, type PastConversation, type SessionEntry, type TabEntry } from "@/types/session";
import { interruptUnanswered } from "@/types/events";
import { LocalVmTasks } from "@/components/localVm/LocalVmTasks";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useWorkspaceSetup } from "@/lib/workspaceSetup";
import { useProjectForge } from "@/lib/projectForge";
import { isGitlab } from "@/lib/forgeWords";
import { announceReadiness, checkAgentReadiness, useSignInReadiness } from "@/lib/agentReadiness";
import { AccountGoneNotice, AccountSwitchNote, tabAccountId, useAccountSwitch } from "@/components/session/AccountSwitch";
import { agentAccounts, supportsHeadlessSignIn, waitForSignIn, type AgentAccountLoginStarted } from "@/lib/agentAccounts";
import type { InlineSignInPhase, InlineSignInState } from "./InlineSignInAction";
import { MentionPeopleContext, useMentionPeople } from "@/components/chat/useMentionPeople";
import { SESSION_STARTING_REASON, isOptimisticSessionId } from "@/lib/optimisticSession";
import { cloudSessionKey, cloudWorkspaceKey, parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import { markMentionsRead, useMentionMarked } from "@/lib/mentionMarks";

const newLoginIncident = () => ({
  attemptId: null as string | null,
  started: null as AgentAccountLoginStarted | null,
  pollController: null as AbortController | null,
  launched: false,
  opening: false,
  consumed: false,
  cancelled: false,
  paused: false,
});

const NO_ENTRIES: OutboxEntry[] = [];
const NO_FOLLOW_UPS: HeldFollowUpInfo[] = [];
const NO_ASKS: Transcript["pendingAsks"] = [];
/** Said on a held message of someone else's in a shared workspace (#1328): the runtime refuses the change too. */
const HELD_NOT_YOURS = "Only whoever sent this message, or a workspace manager, can change it.";
/** A manager deletes or sends anyone's held message, but its words stay its sender's (#1328). */
const HELD_EDIT_NOT_YOURS = "Only whoever sent this message can edit it.";
const STOP_REFUSED = "Only the person driving this tab or an admin can stop the agent.";

/** Generic allowlisted recovery copy for an unexpected local error. */
function safeError(e: unknown): string {
  return RECOVERY_MESSAGES[classifyRecovery(String(e))];
}

/**
 * Local UI action failures (interrupt, model/effort/mode/fast-mode, etc.) keep known
 * transport/account recovery text, but use an action-specific allowlisted sentence instead of
 * generic `RECOVERY_MESSAGES.failed` ("The agent encountered an error...").
 */
function actionFailure(e: unknown, fallback: string): string {
  const kind = classifyRecovery(String(e));
  return otherCodeNotice(e) ?? (kind === "failed" ? fallback : RECOVERY_MESSAGES[kind]);
}

/**
 * A view-change refusal describes that request, not an agent failure.
 * Local PTY/native tabs and cloud tabs retain their usable chat (#644/#816).
 */
export function terminalViewRefusal(message: string): string {
  const said = message.trim();
  return `The terminal view did not open: ${/[.!?]$/.test(said) ? said : `${said}.`}`;
}

/**
 * One tab: its event log, the transcript built from it, and the composer.
 */
/** How many prompts a conversation has had before its next steps (Commit, Create PR, Run it) are offered. */
export const HANDOFF_AFTER_PROMPTS = 5;

/**
 * After a turn that touched files, the obvious next steps as one-click
 * prompts. They only fill the composer; the reader still sends.
 *
 * `deleteWorkspace` is the step after those, once the worktree's pull request
 * has merged. It is the app's own action, not a prompt: an agent is never
 * asked to remove the worktree it runs in. It does not wait for a turn.
 */
/** `target`: the session the steps go to, whose organization's Create PR prompt they carry (PRO-154). */
export function handoffsFor(t: Transcript, changed: boolean, deleteWorkspace?: () => void, github = true, target: string | null = null): Handoff[] | undefined {
  const last = t.turns[t.turns.length - 1];
  // Early in a conversation the work is still being shaped: the steps wait until it has had some prompts.
  const prompts: Handoff[] =
    last?.completed?.status === "ok" && changed && t.turns.length >= HANDOFF_AFTER_PROMPTS
      ? [
          { label: "Commit", prompt: "Commit the current changes with a clear, conventional message. Do not push." },
          ...(github ? [{
            label: "Create PR",
            prompt: withActionPrompt(
              buildCreatePrPrompt({ extraInstructions: getPrefs().createPrInstructions }),
              "createPr",
              target,
            ),
          }] : []),
          { label: "Run it", prompt: "Run the project's dev server or test suite in the background and report the first errors, if any." },
        ]
      : [];
  const steps = deleteWorkspace ? [...prompts, { label: "Delete workspace", run: deleteWorkspace }] : prompts;
  return steps.length ? steps : undefined;
}

/** Once the frame now being drawn is on screen. */
function afterPaint(then: () => void) {
  requestAnimationFrame(() => setTimeout(then, 0));
}

/** The project's name where its path is a key and not a folder: a paired machine's project, a cloud VM without a repository. */
function remoteProjectName(session: SessionEntry, backend: SessionBackend): string | null {
  if (backend.projectName) return backend.projectName;
  const cloud = parseCloudWorkspaceKey(backend.key);
  if (!cloud || session.projectPath !== cloudWorkspaceKey(cloud.orgId, cloud.workspaceId)) return null;
  return findCloudWorkspace(getCloudCatalog(), cloud.orgId, cloud.workspaceId)?.workspace.name ?? "Cloud VM";
}

/** When a conversation ended, as a short local time; the day too when that was not today. */
function endedAt(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const today = new Date().toDateString() === at.toDateString();
  return at.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** What an edited message is sent with again. */
interface EditedAttachments { images: ImageInput[]; files: { name: string; path: string; mediaType?: string }[] }

/** What the backend saves on a tab after a chat reset (session_reset.rs). */
type ResetTab = TabEntry & { resetTurn?: number; resetFilesRestored?: number };

/** "Reset to turn 2 · 3 files restored" */
export function resetNotice(tab: TabEntry): string {
  const { resetTurn, resetFilesRestored } = tab as ResetTab;
  const reset = typeof resetTurn === "number" && resetTurn > 0 ? `Reset to turn ${resetTurn}` : "Chat reset";
  return typeof resetFilesRestored === "number" ? `${reset} · ${resetFilesRestored} ${resetFilesRestored === 1 ? "file" : "files"} restored` : reset;
}

export function TabView({
  session,
  tab,
  active,
  focused = active,
  continuationOpen = false,
  backend: given,
  gitSource,
  fileSourceKey,
  fileRoot,
  workspace,
  emptyState,
}: {
  session: SessionEntry;
  tab: TabEntry;
  active: boolean;
  /** Both split panes are active; only the focused one owns keyboard shortcuts. */
  focused?: boolean;
  continuationOpen?: boolean;
  /** Where the tab runs; the local Tauri commands when absent. */
  backend?: SessionBackend;
  /** A cloud session's Git, for the after-turn handoffs; a local one reads its checkout. */
  gitSource?: GitSource;
  /** Remote file source key (`cloud:...` or `machine:...`) for Right Sidebar chat file links. */
  fileSourceKey?: string;
  /** Remote workspace root (e.g. `cloud.root`) for Right Sidebar chat file links. */
  fileRoot?: string;
  /** The worktree the session runs in, on the host that owns it; absent in a project's main directory. */
  workspace?: RemovableWorkspace;
  /** Custom empty-state content rendered when the chat has no messages yet. */
  emptyState?: React.ReactNode;
}) {
  const backend = given ?? localSessionBackend(session.id);
  const optimistic = isOptimisticSessionId(session.id);
  // PRO-154: the session's organization's prompts, read before its steps and second opinions are offered.
  useSharedPromptsFor(optimistic ? null : session.id);
  const local = backend.caps.local;
  const transcriptPeople = useMentionPeople(local ? null : parseCloudWorkspaceKey(backend.key)?.orgId, null);
  // Local VM task cards are behind Settings → Experimental → Local VM tasks (PRO-114).
  const localVmTasks = useExperimentalSettings(local && !optimistic)?.localVmTasks === true;
  const setup = useWorkspaceSetup(local && !optimistic ? session.id : null);
  const isGit = useSessionIsGit(session, local && !optimistic);
  const forge = useProjectForge(local && isGit && !optimistic ? session.projectPath || session.cwd : null);
  const autoPrPlace = useMemo(() => ({ isGit, forge }), [isGit, forge]);
  // Subscribe only to committed events and metadata here; high-frequency streaming
  // deltas are isolated inside StreamingChat so TabView and Composer stay idle at 60fps.
  const log = useTabLogCommitted(backend.logSessionId, tab.id);
  const attachmentDraft = useAttachmentDraft(true, tab.id);
  const { moveTo: moveAttachments, current: attachmentsRef, setAttachments } = attachmentDraft;
  /** What is typed and attached here but not sent goes on in `to`: the chat the reader is in after a switch. */
  const moveComposer = useCallback((to: string) => {
    const text = getDraft(tab.id);
    if (text && !getDraft(to)) {
      setDraft(to, text);
      setDraft(tab.id, "");
    }
    moveAttachments(to);
  }, [moveAttachments, tab.id]);
  // A cloud command's refusal says what happened to it (queued, view only, no key yet).
  const commandError = useCallback((e: unknown) => {
    const message = e instanceof Error ? e.message : null;
    if (message && message === backend.readOnlyReason) return message;
    return cloudCommandError(e);
  }, [backend.readOnlyReason]);
  const sendScope = composerSendScope(backend, tab.id);
  const sendState = useComposerSend(sendScope);
  // Native Codex still on its turn refused a send (#815): a refusal of the request, not a failure of the turn.
  // The composer says so with the message back in it; nothing is raised and the tab is left as it is.
  const sendNotice = local && sendState.error != null ? requestRefusalNotice(sendState.error) : null;
  const sendBusy = sendNotice !== null;
  const [busyRefused, setBusyRefused] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<{
    endSeq: number | null;
    boundary?: ResetBoundary;
    mode?: "undo" | "edit" | "redo";
    target?: ResetTarget;
    initialPreview?: ResetChatPreview | null;
    onConfirmed?: () => Promise<void> | void;
    onCancelled?: () => void;
  } | null>(null);
  const [snippetPrompt, setSnippetPrompt] = useState<string | null>(null);
  const [editingHeldIndex, setEditingHeldIndex] = useState<number | null>(null);
  const sentAfter = useCallback(() => Math.max(lastSeq(backend.logSessionId, tab.id),
    local ? getTabLog(backend.logSessionId, tab.id).lastProgressSeq ?? 0 : 0), [backend.logSessionId, tab.id, local]);
  const [localError, setLocalError] = useState<{ message: string; afterSeq: number; recovery: RecoveryKind | null } | null>(null);
  const setError = useCallback((message: string | null, recovery: RecoveryKind | null = null) =>
    setLocalError(message ? { message, recovery, afterSeq: sentAfter() } : null), [sentAfter]);
  const localErrorSuperseded = useTabLogProgressPast(
    backend.logSessionId,
    tab.id,
    local && localError ? localError.afterSeq : null,
  );
  const currentLocalError = localError && !localErrorSuperseded ? localError : null;
  const error = currentLocalError?.message
    ?? (sendState.error != null && !sendBusy
      ? (local ? safeError(sendState.error) : commandError(sendState.error)) : null);
  const views = useTabViews();
  // A cloud tab's terminal view (PRO-86) attaches to its CLI on the VM; it is
  // only there while the runtime serves it, else the tab shows its chat.
  const remoteTerminal = !local && terminalViewOf(backend, tab).available ? (backend.agentTerminal ?? null) : null;
  const terminalMode = tabViewIn(views.views, tab) === "terminal" && (local || !!remoteTerminal);
  const viewError = views.errors[tab.id] ?? null;
  // Over the tab, whatever the composer already says (a lease, view only): the switch is in the header.
  const viewRefusal = viewError && (!local || isPtyFirst(tab.harness)) ? terminalViewRefusal(viewError) : null;
  // On local tabs, transitioning into an active turn (e.g. swarm board wake or external send) supersedes
  // stale composer notices. Cloud/machine `commandError` notices stay readable until the next send or dismiss.
  const prevStatusRef = useRef<{ tabId: string; status: TabEntry["status"] }>({ tabId: tab.id, status: tab.status });
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = { tabId: tab.id, status: tab.status };
    if (local && prev.tabId === tab.id && prev.status !== "in_progress" && tab.status === "in_progress") {
      setLocalError(null);
      clearComposerSendError(sendScope, { keepRefusal: true });
      clearTabViewError(tab.id);
    }
  }, [local, tab.id, tab.status, sendScope]);
  const terms = useTerminals();
  const ptyFirst = local && isPtyFirst(tab.harness);
  const paneId = tabPaneId(tab);
  const pane = terms.panes.find((p) => p.id === paneId);
  // A tab follows what runs in its terminal (#437). `terminalTab`: no agent is there, and the tab is a
  // terminal whose chat is the conversation it last held, to read and to resume. `byHand`: its agent
  // was started in the terminal by hand, and the chat is that CLI's conversation, followed.
  const terminalTab = local && isTerminalTab(tab);
  const byHand = local && isByHand(tab);
  // Narrow selectors keep hidden mounted tabs from re-rendering when unrelated sessions update.
  const harnesses = useSessionSelector((store) => store.harnesses);
  const selectAutoPrProject = useCallback(
    (store: { projects: import("@/types/session").Project[] }) =>
      store.projects.find((candidate) => candidate.path === session.projectPath),
    [session.projectPath],
  );
  const autoPrProject = useSessionSelector(selectAutoPrProject);
  const agentName = useCallback((harness: string) => harnesses.find((candidate) => candidate.id === harness)?.name ?? harness, [harnesses]);
  const agentLabel = agentName(tab.harness);
  // An earlier conversation of this tab that is being read, in place of the one it holds now.
  const [viewing, setViewing] = useState<PastConversation | null>(null);
  // The trigger is the button itself, so a mouse click, an accessibility press and Return all open it.
  const conversationsMenu = useRowMenu();
  const [resuming, setResuming] = useState(false);
  const readOnly = terminalTab || !!viewing;
  const [answering, setAnswering] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const recoveryLock = useRef(false);
  const [stopped, setStopped] = useState(false);
  const [continueOpen, setContinueOpen] = useState(false);
  const [linkDirOpen, setLinkDirOpen] = useState(false);
  const [terminalCommand, setTerminalCommand] = useState<string | null>(null);
  const keysOf = useShortcutKeycaps();
  useEffect(() => {
    if (!terminalMode) setTerminalCommand(null);
  }, [terminalMode]);
  const allLocalModels = useModels();
  const { models, refresh: refreshPickerModels } = usePickerModels(useModels(tab.harness), !local, backend.modelClient, tab.harness);
  // The tab's log holds every conversation it has held; the chat is one of them.
  const conversation = viewing ? (viewing.id ?? null) : (tab.conversation ?? null);
  // Built on as the log grows (#727): `events` and the transcript stay the
  // same objects while only a streaming preview moves, so nothing below is
  // worked out again for it, and a new event costs as much in a long
  // conversation as in a short one.
  const view = useConversationView(log, conversation);
  const eventVersion = view.eventVersion();
  const talked = view.conversationsWithMessages();
  // The ones before the current that have anything in them, newest first.
  // While older tail pages remain unloaded, keep recorded past conversations
  // selectable so their markers outside the newest tail stay reachable.
  const earlier = useMemo(
    () => (tab.history ?? []).filter((past) => log.hasMoreOlder || talked.has(past.id ?? null)).reverse(),
    [tab.history, talked, log.hasMoreOlder],
  );
  const eventRecovery = readOnly ? null : view.recovery();
  // PRO-30: on a shared cloud workspace, who may send, stop and answer here.
  const shared = backend.collab ?? null;
  const collab = useCollab(shared?.key ?? `local:${session.id}`);
  const collabLive = !!shared?.client && collab.available && !!shared.you;
  // The roster gives names to presence, leases and follow-ups; only a live shared workspace shows them.
  const nameOf = usePeople(collabLive);
  // A lease is the live runtime's word: while reconnecting, the last one seen says nothing about who drives now.
  const lease = shared && collabLive ? (collab.leases[tab.id] ?? null) : null;
  const now = useNowUntil(lease?.expiresAt);
  const tabLive = tab.status === "in_progress" || tab.status === "waiting";
  const gate = shared ? tabGate(shared.you, lease, now, tabLive, nameOf) : null;
  const mayHandOff = !readOnly && backend.caps.write && !backend.readOnlyReason && (!gate || gate.mayConfigure);
  const counterpart = local && mayHandOff ? otherAgent(tab.harness, harnesses) : undefined;
  // A remote session hands off on its runtime (#1327), to an agent installed there: the other one, named
  // even when the handoff is off so the composer can say why, and offered once the runtime lists it.
  const cloudParsed = local ? null : parseCloudWorkspaceKey(backend.key);
  const cloudWorkspaceIdKey = cloudParsed ? cloudWorkspaceKey(cloudParsed.orgId, cloudParsed.workspaceId) : null;
  const runtimeModelsState = useRuntimeModelsState(local ? null : backend.modelClient, cloudWorkspaceIdKey);
  const runtimeModels = runtimeModelsState.reading ?? runtimeModelsState.remembered;
  const runtimeAgents = runtimeModels?.agents ?? null;
  const antigravityStatus = useCloudAntigravityStatus(local ? null : backend.modelClient);
  const isBotSession = actingBotOf(session) !== null;
  const remoteSessionHarnessesKey = local
    ? ""
    : session.tabs.map((candidate) => baseLocalHarness(candidate.harness)).join("\0");
  const sessionHarnesses = useMemo(
    () => (remoteSessionHarnessesKey ? remoteSessionHarnessesKey.split("\0") : []),
    [remoteSessionHarnessesKey],
  );
  const unifiedModels = useMemo(() => {
    const rawHarnesses = local
      ? harnesses.filter((h) => h.available).map((h) => h.id)
      : fallbackCloudHarnesses(runtimeAgents, sessionHarnesses);
    // Bots only receive role/memory instructions and permission enforcement on supported agents (`bots::chat::takes_bot_instructions`).
    const availableHarnesses = isBotSession
      ? rawHarnesses.filter((id) => BOT_SUPPORTED_HARNESSES.has(id.toLowerCase()))
      : rawHarnesses;
    const sourceModels = local
      ? [...models, ...allLocalModels]
      : (runtimeModels?.models ?? models);
    return buildUnifiedModelChoices(sourceModels, {
      availableHarnesses,
      currentHarness: tab.harness,
      currentModel: tab.model,
      currentModelLabel: tab.model ? modelLabel(tab.harness, tab.model) : null,
    });
  }, [allLocalModels, harnesses, isBotSession, local, models, runtimeAgents, runtimeModels, sessionHarnesses, tab.harness, tab.model]);
  const remoteOther = !local && !readOnly ? otherAgent(tab.harness, harnesses.map((harness) => ({ ...harness, available: true }))) : undefined;
  const handoff = !local && mayHandOff ? backend.handoff : undefined;
  const remoteCounterpart = handoff && remoteOther && runtimeAgents?.some((agent) => agent.id === remoteOther.id) ? remoteOther : undefined;
  // The dialog keeps the actions it was opened with: a backend rebuilt meanwhile (a new outbox, a reconnect) neither reloads nor closes it.
  const [remoteHandoff, setRemoteHandoff] = useState<{ agent: string; model?: string; effort?: string | null; purpose: RemoteHandoffPurpose; actions: HandoffActions } | null>(null);
  const handOffTo = remoteCounterpart && handoff ? (purpose: RemoteHandoffPurpose) => setRemoteHandoff({ agent: remoteCounterpart.id, purpose, actions: handoff }) : undefined;
  const [deviceHandoffOpen, setDeviceHandoffOpen] = useState(false);
  const handoffLock = useSourceLockState(tab.id);
  const fencedForHandoff = handoffLock !== null;
  const [notesOpen, setNotesOpen] = useState(false);
  // The retry and resume flows restart a local agent process; a cloud tab's runtime recovers itself.
  // A tab that is a terminal has no agent to recover: what went wrong there is said as it is.
  const { status: accountStatus } = useAccount();
  // A cloud tab whose agent runs on its organization's login, at the provider's usage limit: an admin has to act
  // (PRO-200, design 17.13). Only when the runtime says the tab started on that login, not a route. A cloud backend
  // offers no other recovery card: this one is drawn from the runtime's own recovery event.
  const cloudOrg = local ? null : parseCloudWorkspaceKey(backend.key)?.orgId ?? null;
  const orgUsageLimit = !readOnly && eventRecovery === "usage_limit" && !!cloudOrg && phase2Ready(accountStatus, cloudOrg, "usageLimitCard")
    && backend.agentLogin?.(tab.id) === "organization";
  const recovery = readOnly ? null
    : backend.caps.recovery ? eventRecovery ?? (tab.status !== "in_progress" ? currentLocalError?.recovery ?? null : null)
    : orgUsageLimit ? "usage_limit" : null;
  const loginTurn = view.lastUserTurnSeq();

  // One headless OAuth sign-in and one automatic authenticated retry belong to this turn.
  // Replacing or unmounting its view revokes even work already awaiting Stop.
  const initialLogin = useMemo(newLoginIncident,
    [backend.key, backend.generation, session.id, tab.id, tab.harness, conversation, tab.front, loginTurn]);
  const [replacementLogin, setReplacementLogin] = useState<{ initial: typeof initialLogin; incident: typeof initialLogin } | null>(null);
  const loginIncident = replacementLogin?.initial === initialLogin ? replacementLogin.incident : initialLogin;
  const currentLogin = useRef(loginIncident);
  currentLogin.current = loginIncident;
  const [loginPending, setLoginPending] = useState<typeof loginIncident | null>(null);
  const [inlineSignIn, setInlineSignIn] = useState<{
    incident: typeof initialLogin;
    phase: InlineSignInPhase;
    started: AgentAccountLoginStarted | null;
    error: string | null;
  } | null>(null);
  const continuationLogin = useRef<typeof loginIncident | null>(null);
  const abortIncidentAttempt = useCallback((incident: typeof initialLogin) => {
    incident.pollController?.abort();
    incident.pollController = null;
    const attemptId = incident.attemptId;
    incident.attemptId = null;
    if (attemptId) void agentAccounts.addCancel(attemptId).catch(() => {});
  }, []);
  useEffect(() => {
    loginIncident.cancelled = false;
    return () => {
      loginIncident.cancelled = true;
      abortIncidentAttempt(loginIncident);
    };
  }, [loginIncident, abortIncidentAttempt]);
  const cancelLogin = () => {
    currentLogin.current.cancelled = true;
    abortIncidentAttempt(currentLogin.current);
    setLoginPending(null);
    setInlineSignIn(null);
  };
  const restoreContinuationLogin = () => {
    const incident = continuationLogin.current;
    continuationLogin.current = null;
    if (!incident || incident !== currentLogin.current || incident.cancelled) return;
    incident.paused = false;
    // Opening the dialog stops the process and clears its recovery event.
    // Dismissing it leaves the interrupted turn available to sign in/retry.
    setError(RECOVERY_MESSAGES.signed_out, "signed_out");
  };


  const backendRef = useRef(backend);
  backendRef.current = backend;
  // History-load / live-subscribe failures are recorded on `log.loadError` / `backend.historyError`
  // and surfaced by Chat with a Retry control; never map them into a generic "agent encountered an error"
  // composer banner over a live or working session. Also reset stale `localError` on tab/backend changes.
  useEffect(() => {
    setLocalError(null);
    return backendRef.current.openTab(tab.id, () => undefined) ?? undefined;
  }, [backend.key, backend.generation, tab.id]);
  // Read again whenever what a tab attaches to changes, as the tab itself is.
  const readEarlierTab = useCallback((tabId: string) => backendRef.current.readTab?.(tabId), [backend.key, backend.generation]);

  // A PTY-first tab is its CLI, so opening the tab starts it. Idempotent, and
  // the pane it lands in is adopted from the backend's own event.
  // Again when what is in its terminal changes: a tab that became a terminal is given its shell.
  // Shown in its chat, an archived or removed-workspace session's agent, or one stopped for sitting idle, waits for
  // its next message instead (#696); a terminal view needs its CLI whatever it is.
  const front = tab.front ?? "agent";
  useEffect(() => {
    if (active && ptyFirst && !optimistic) void startTabAgent(session, tab, { opened: tabViewIn(views.views, tab) !== "terminal" });
  }, [active, ptyFirst, optimistic, session.id, tab.id, front]);

  // The face picked for what was in the terminal before does not stand for what is there now. Neither
  // does "Session closed": that was said of the agent Stop ended, not of the one there since.
  const shownFront = useRef(front);
  useEffect(() => {
    if (shownFront.current === front) return;
    shownFront.current = front;
    forgetTabView(tab.id);
    setStopped(false);
  }, [front, tab.id]);

  // An earlier conversation is read until the tab moves on, or it is no longer one of the tab's.
  useEffect(() => {
    if (viewing && !(tab.history ?? []).some((past) => (past.id ?? null) === (viewing.id ?? null))) setViewing(null);
  }, [tab.history, viewing]);

  // Viewing a past conversation on a tail-loaded local tab needs the older
  // pages where that conversation lives.
  useEffect(() => {
    if (local && viewing && log.hasMoreOlder) {
      void loadAllOlderTabEvents(backend.logSessionId, tab.id);
    }
  }, [local, viewing, log.hasMoreOlder, backend.logSessionId, tab.id]);

  /** Start the tab's agent again on one of its conversations, in the place of the idle shell. */
  const resume = useCallback(
    (target: Resumable) => {
      setResuming(true);
      setError(null);
      void agentApi
        .resumeConversation(session.id, tab.id, target.harness, target.providerSessionId)
        .then(() => setViewing(null))
        .catch((e) => setError(errorMessage(e)))
        .finally(() => setResuming(false));
    },
    [session.id, tab.id],
  );

  useTabRead(active, backend.key, tab, backend.markRead);
  // A mention's @ on the session row goes while the session is on screen here (PRO-141),
  // including a mention that arrives while it is.
  const mentionedWorkspace = local ? null : parseCloudWorkspaceKey(backend.key);
  const mentionKey = mentionedWorkspace ? cloudSessionKey(mentionedWorkspace.orgId, mentionedWorkspace.workspaceId, backend.logSessionId) : "";
  const mentionedHere = useMentionMarked(mentionKey);
  useEffect(() => {
    if (active && mentionedHere && mentionedWorkspace) markMentionsRead(mentionedWorkspace.orgId, mentionedWorkspace.workspaceId, backend.logSessionId);
  }, [active, mentionedHere, mentionedWorkspace?.orgId, mentionedWorkspace?.workspaceId, backend.logSessionId]);

  // Nothing is running in a conversation that is only being read. A remote session offers it
  // through its runtime (#1326) when that keeps the turns' checkpoints; `unavailable` says why not.
  const turnActions = backend.turns;
  const canReset = !!turnActions?.reset && !readOnly && backend.caps.write && !byHand && !tab.history?.length && !tab.conversation
    && !(local && session.worktreeRemoved);
  const live = !readOnly && (tab.status === "in_progress" || tab.status === "waiting");
  // Actively running a turn: the composer's working placeholder, TurnTrackPill (Steer/Queue/Interrupt),
  // and Stop button belong only to an in-progress turn, never to a stopped/waiting/Needs-attention tab.
  const working = !readOnly && tab.status === "in_progress" && !recovery;
  // Fork from a turn (PRO-379): Claude and Codex, whatever their chat runs over here, or a remote runtime with fork.
  const forkSupportedAgent = tab.harness === "claude" || tab.harness === "codex";
  const canFork = canReset && forkSupportedAgent && (local || !!turnActions?.fork);
  const chatUnavailable = useMemo(() => {
    if (readOnly) return undefined;
    if (!canFork && canReset && !backend.unavailable?.fork) {
      return {
        ...backend.unavailable,
        fork: !forkSupportedAgent
          ? `${agentLabel} chats can't be forked from a turn.`
          : "This chat can't be forked from a turn where it runs.",
      };
    }
    return backend.unavailable;
  }, [readOnly, canFork, canReset, backend.unavailable, forkSupportedAgent, agentLabel]);
  const turnSettings = useMemo(() => ({ effort: tab.effort, permissionMode: tab.permissionMode }), [tab.effort, tab.permissionMode]);
  // Switch account (#980): this computer's accounts, so a local tab's only, and not while it is only read.
  const accountSwitch = useAccountSwitch(session, tab, local && !readOnly);
  // Only while the turn it met runs: once that has ended, the message in the composer is simply unsent. A command
  // native Codex cannot run (#1498) is refused whatever the turn is doing, so that notice stays until the next send.
  const commandNotice = local && sendState.error != null ? unsupportedCommandNotice(sendState.error) : null;
  const checkoutNotice = local && sendState.error != null ? checkoutRefusalNotice(sendState.error) : null;
  // Refusals from recovery/resend actions (`refused()`) live in `busyRefused`.
  // Checkout and unsupported-command refusals apply on idle tabs too, unlike turn-busy notices.
  const actionCommandNotice = busyRefused ? unsupportedCommandNotice(busyRefused) : null;
  const actionCheckoutNotice = busyRefused ? checkoutRefusalNotice(busyRefused) : null;
  // G27: a cancelled message the runtime took after all is sent; the composer says so until the next send.
  const lateNotice = sendState.deliveredAfterCancel
    ? "That message had already reached the agent, so cancelling couldn’t stop it. It was sent and taken out of the composer."
    : null;
  const busyNotice = commandNotice ?? checkoutNotice ?? actionCommandNotice ?? actionCheckoutNotice ?? lateNotice ?? (live ? sendNotice ?? busyRefused : null);
  useEffect(() => {
    if (!live) {
      setBusyRefused((current) => (current && (checkoutRefusalNotice(current) || unsupportedCommandNotice(current)) ? current : null));
    }
  }, [live]);
  const projected = view.transcript(live);
  const transcript = useMemo(() => log.permissionResponses?.size && projected.pendingAsks.length
    ? { ...projected, pendingAsks: projected.pendingAsks.filter(ask => log.permissionResponses?.get(ask.requestId) !== "answered") }
    : projected, [projected, log.permissionResponses]);
  const pendingAsksRef = useRef(transcript.pendingAsks);
  pendingAsksRef.current = transcript.pendingAsks;
  // The live terminal can need an answer even while the chat's selection is
  // historical. Hidden tabs and history shown in the chat do not hold notices.
  useNoticeDeferral(active && (terminalMode || !readOnly) && (!!recovery || tab.status === "waiting"));
  // Whether the session's checkout differs from where the conversation
  // started, by tree diff, so a shell heredoc counts as much as an edit tool.
  const changeEvents = view.changeRangeEvents();
  const range = useMemo(() => changeRange(changeEvents, session.baseRef), [changeEvents, session.baseRef]);
  const changes = useChanges(local ? (session.cwd ? localGitSource(session.cwd) : undefined) : gitSource, range, isGit && active && !live && !optimistic);

  // What of this tab's warnings is on screen, and what is pressed about them (#815). A local tab's only: a
  // cloud tab's runtime recovers itself. Shown means in front, in a window that is not hidden.
  const reporter = useMemo(
    () => (local && backend.caps.recovery && !readOnly ? reporterFor(backend.logSessionId, tab.id, active) : null),
    [local, backend.caps.recovery, readOnly, backend.logSessionId, tab.id, active],
  );
  // Until the saved conversation is read, an empty chat is one still loading, not one with nothing in it.
  const stillLoading = !readOnly && !(local ? log.loadError : backend.historyError?.(tab.id)) && (!!tab.loadingHistory || (local && !log.loaded));
  // What a waiting tab waits for is in its conversation: while that loads, only a question already read is shown.
  const waitingShown = tab.status === "waiting" && (transcript.pendingAsks.length > 0 || !stillLoading);
  const lastTurn = transcript.turns.at(-1);
  // A settled failed turn already renders a single inline FailureCard in chat
  // (with its error text, agent detail, Retry, and Retry in a new chat / Compact).
  // Suppress the composer RecoveryBanner only when FailureCard actually renders
  // actionable controls for this recovery, so we neither duplicate the card nor
  // strand the user without actions.
  const lastTurnFailure = useMemo(() => (lastTurn ? failureOf(lastTurn) : null), [lastTurn]);
  const failureCardHandlesRecovery = useMemo(() => {
    if (terminalMode || transcript.pendingAsks.length > 0 || !lastTurn || !lastTurnFailure) return false;
    const canRetryInChat = !!backend.resendMessage && !gate?.blocked && !readOnly && lastTurn.prompt?.seq != null && !lastTurn.prompt.withdrawn;
    const canRetryInNewChat = !!lastTurn.prompt && ((local && mayHandOff) || !!handoff);
    if (recovery === "context_limit") {
      const canCompact = !readOnly && backend.caps.write && !gate?.blocked;
      return isContextLimitError(lastTurnFailure.text, lastTurnFailure.detail) && (canCompact || canRetryInNewChat);
    }
    if (recovery === "invalid_request") {
      const canCompact = !readOnly && backend.caps.write && !gate?.blocked;
      return isInvalidRequestError(lastTurnFailure.text, lastTurnFailure.detail) && (canCompact || canRetryInNewChat || canRetryInChat);
    }
    if (recovery === "failed") {
      return canRetryInChat || canRetryInNewChat;
    }
    return false;
  }, [terminalMode, transcript.pendingAsks.length, lastTurn, lastTurnFailure, backend.resendMessage, backend.caps.write, gate?.blocked, readOnly, local, mayHandOff, handoff, recovery]);
  // A cloud chat has no recovery card, and its runtime marks a turn its restart cut off as waiting: this is what it waits for.
  const mayContinueCutOff = !local && !readOnly && !recovery && tab.status !== "in_progress" && !transcript.pendingAsks.length
    && backend.caps.write && !gate?.blocked && cutOffByRestart(lastTurn);
  // The agent went on without this answer. A person who comes back can still give it: it goes as a message.
  const [putAway, setPutAway] = useState<string | null>(null);
  const lateKey = transcript.lateQuestion ? lateQuestionKey(tab.id, transcript.lateQuestion.requestId) : null;
  const wasPutAway = useMemo(() => lateKey !== null && isLateQuestionPutAway(lateKey), [lateKey]);
  const lateQuestion = !readOnly && backend.caps.write && !gate?.blocked && !transcript.pendingAsks.length && !wasPutAway && lateKey !== putAway ? transcript.lateQuestion : undefined;
  const warningUp = !failureCardHandlesRecovery && (!!recovery || (waitingShown && !transcript.pendingAsks.length));
  const bannerShown = useExposure({ reporter, surface: "banner", present: warningUp, reason: recovery, placement: terminalMode ? "top" : "composer" });
  const actionError = error ?? (local && viewError && !viewRefusal ? safeError(viewError) : null);
  // The folder holds other code by now: refused with what to do, whatever the turn is doing, and wherever it was sent
  // from. The buttons under a message and in the warning say what they were refused with in `busyRefused`.
  const otherCode = !local ? null : (sendState.error != null ? otherCodeNotice(sendState.error) : null) ?? (busyRefused ? otherCodeNotice(busyRefused) : null);
  const notice = otherCode ?? busyNotice ?? (recovery && actionError === RECOVERY_MESSAGES[recovery] ? null : actionError);
  const noticeShown = useExposure({ reporter, surface: "composer_notice", present: !!notice && !terminalMode, reason: otherCode || busyNotice || !notice ? null : classifyRecovery(notice) });
  // The warning the dialog was opened for, which Stop has taken down by the time it shows.
  const [continueFor, setContinueFor] = useState<RecoveryKind | null>(null);
  const dialogShown = useExposure({ reporter, surface: "dialog", present: continueOpen, reason: continueFor });
  const continueDone = useRef<ReturnType<ReturnType<typeof actionReports>["start"]> | null>(null);
  const pressedState = useRef({ recovery, status: tab.status });
  pressedState.current = { recovery, status: tab.status };
  const actions = useMemo(() => actionReports(reporter, () => ({
    reason: pressedState.current.recovery, tabStatus: pressedState.current.status,
    sinceExposureMs: bannerShown.sinceMs() ?? noticeShown.sinceMs(),
  })), [reporter, bannerShown, noticeShown]);

  // Once the worktree's pull request has merged, the chat offers to delete
  // it. Read while the chat is shown and no turn runs in this session, so a
  // merge made elsewhere appears without a new turn.
  const sessionLive = session.tabs.some((t) => turnLive(t.status));
  const disposition = useWorkspaceDisposition(workspace?.host, active && !terminalMode && !sessionLive && !optimistic);
  const offerDelete = !!workspace && offersWorkspaceDelete(disposition, sessionLive || workspace.host.turnRunning(disposition?.sessionIds ?? []));
  // Only ever the standard removal dialog: it checks again, names the sessions that go, and asks.
  const deleteWorkspace = offerDelete ? () => openWorkspaceDelete(workspace.projectPath, workspace.path, workspace.name, workspace.host) : undefined;

  const blockedRef = useRef<string | null>(null);
  blockedRef.current = gate?.blocked ?? null;
  // The composer has already put the message in the chat and taken it back
  // out of the draft (#727); a failure puts it back there.
  const { followUps } = usePrefs();
  // A cloud or machine tab's runtime holds its follow-ups itself (#1328); a local tab's are in its events.
  const remoteFollowUps = backend.outbox?.followUps(tab.id) ?? NO_FOLLOW_UPS;
  const remoteFollowUpsPaused = backend.outbox?.followUpsPaused?.(tab.id) ?? false;
  /** While the chat waits for its limit, only "Send now" in the queue goes past the wait, not a new message. */
  const waitsForLimit = useRef(false);
  const localHeldQueue = view.heldQueue();
  // What waited at the last history read, when it held something: that may not be among the events that are loaded.
  const waited = log.held?.held.items.length ? log.held : null;
  const waitedVersion = waited && view.eventVersion();
  const heldQueue = useMemo(
    () => (backend.outbox ? heldQueueFromFollowUps(remoteFollowUps, remoteFollowUpsPaused) : waited ? heldQueueFrom(view.events(), waited) : localHeldQueue),
    [backend.outbox, remoteFollowUps, remoteFollowUpsPaused, view, waited, waitedVersion, localHeldQueue],
  );
  useEffect(() => {
    noteTabHeldCount(tab.id, heldQueue.items.length);
    return () => noteTabHeldCount(tab.id, 0);
  }, [tab.id, heldQueue.items.length]);
  const changeHeldQueue = useCallback(async (change: HeldQueueChange) => {
    if (blockedRef.current) throw new Error(blockedRef.current);
    if (!backend.changeHeldQueue) throw new Error("This session does not support held follow-ups.");
    if (change.type === "edit") {
      const item = heldQueue.items.find(item => item.id === change.id);
      const problem = goalCommandProblem(change.text, tab.harness, !!(item?.images.length || item?.files?.length), (backend.commands?.(tab) ?? (local ? localCommands(session.cwd, tab.harness) : null))?.known()?.commands ?? []);
      if (problem === "unsupported") throw new Error("Goals work in Codex tabs only. Open a Codex tab to set a goal, or change this held message's text.");
      if (problem === "empty") throw new Error("Type a goal after /goal, like “/goal ship saved views with tests”.");
    }
    const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
    const out = await backend.changeHeldQueue(tab.id, change);
    settle(out);
  }, [backend, tab, heldQueue, local, session.cwd]);
  const openPlanAsk = useMemo(
    () => (!recovery && tab.status === "waiting" ? transcript.pendingAsks.find((ask) => ask.kind === "permission" && ask.toolName === "ExitPlanMode") ?? null : null),
    [recovery, tab.status, transcript.pendingAsks],
  );
  const openPlanAskRef = useRef(openPlanAsk);
  openPlanAskRef.current = openPlanAsk;
  const answerTab = useMemo(() => ({ prefix: requestKey(backend.key, tab.id, ""), queuedPermissions: local && (tab.harness === "opencode" || tab.transport === "experimentalCodexStdio") }), [backend.key, tab.id, local, tab.harness, tab.transport]);
  useEffect(() => {
    for (const ask of transcript.pendingAsks) clearSupersededAnswer(answerTab.prefix + ask.requestId, ask.seq);
  }, [answerTab.prefix, transcript.pendingAsks]);
  /** Rejects unless the words went out: the composer then has them back. */
  const sendPlanFeedback = useCallback(async (requestId: string, words: string) => {
    setError(null);
    setPermissionNotice(null);
    let outcome: PermissionAnswerOutcome;
    try {
      const ask = pendingAsksRef.current.find((candidate) => candidate.requestId === requestId);
      const key = answerTab.prefix + requestId;
      outcome = await giveAnswer(
        key,
        { id: "deny", label: "Deny" },
        () => local
          ? respondPermissionOnce(backend.logSessionId, tab.id, requestId,
            () => backend.respondPermission(tab.id, requestId, "deny", words))
          : backend.respondPermission(tab.id, requestId, "deny", words).then(() => "sent" as const),
        false,
        ask?.seq,
      );
    } catch (e) {
      setError(local ? actionFailure(e, "Couldn’t send your feedback on the plan. It is in the message box; send it again from there.") : commandError(e));
      throw e;
    }
    if (outcome === "sent") return;
    const answered = "This plan was already answered, so your feedback was not sent. Send it again to give it to the agent as a message.";
    setError(answered);
    throw new Error(answered);
  }, [answerTab.prefix, backend, local, tab.id, setError, commandError]);
  /**
   * After a switch of agent, the first message carries the history the switch held for it. A command goes
   * on its own and the history waits for the next message; a message of only an image or a file carries it.
   */
  const carryHandoff = useCallback((text: string, attached: boolean): { text: string; carried: boolean } => {
    const waiting = pendingHandoff(tab.id);
    if (!waiting || /^\s*[/!]/.test(text) || (!text.trim() && !attached)) return { text, carried: false };
    return { text: withUserMessage(waiting, text.trim() ? text : ATTACHMENT_ONLY_MESSAGE), carried: true };
  }, [tab.id]);
  const send = useCallback(
    async (text: string, images: ImageInput[], alternate = false, files?: FileInput[]) => {
      // A viewer, or someone else holds this tab's lease (PRO-30): nothing is queued.
      if (blockedRef.current) throw new Error(blockedRef.current);
      // Composer text while an ExitPlanMode plan card is open rejects the plan with that feedback message (PRO-221).
      const planAsk = openPlanAskRef.current;
      if (planAsk && text.trim() && !images.length && !files?.length) {
        await sendPlanFeedback(planAsk.requestId, text.trim());
        return;
      }
      currentLogin.current.cancelled = true;
      setLoginPending(null);
      setError(null);
      clearComposerSendError(sendScope);
      clearTabViewError(tab.id);
      setBusyRefused(null);
      setStopped(false);
      const carried = carryHandoff(text, images.length > 0 || !!files?.length);
      const carriesHandoff = carried.carried;
      text = carried.text;
      // Each local send is timed, by this window's clock: Send pressed, the
      // message first on screen as sending, the runtime's answer here, and the
      // message on screen as sent. The runtime notes when it received the
      // send and when the agent took it, beside these.
      const pressedAt = Date.now();
      let drawnAt: number | undefined;
      afterPaint(() => { drawnAt = Date.now(); });
      // A message into a running turn, or held for its end, starts no run: the next one of its own does.
      if (local && !optimistic && tab.status !== "in_progress") {
        const automated = withAutoPr({ session, tabId: tab.id, project: autoPrProject, place: autoPrPlace, text });
        text = typeof automated === "string" ? automated : await automated;
      }
      // A held follow-up's files (PRO-290) are stored now and held by reference, like a sent message's.
      const currentFollowUps = getPrefs().followUps ?? followUps;
      const asked = followUpRoute(currentFollowUps, alternate);
      // At the plan's limit a message sent now would only be refused, and end the wait: it joins the queue.
      const route = files?.length && !backend.storeFiles ? "now" : asked === "now" && waitsForLimit.current ? "hold" : asked;
      // "Now" on a cloud or machine tab whose runtime holds follow-ups (#1328): into the running turn,
      // as a local CLI takes a message mid-turn. Words only: a command, a goal or an attachment is held.
      const steerNow = !local && !!backend.changeHeldQueue && backend.caps.steer && route === "now" && tab.status === "in_progress"
        && !images.length && !files?.length && !/^\s*[/!]/.test(text) && goalCommand(text) === null;
      try {
        const held = backend.changeHeldQueue && route !== "now";
        const stored = held && files?.length && backend.storeFiles ? await backend.storeFiles(files) : undefined;
        const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
        const out = steerNow
          ? await backend.steer(tab.id, text).then(() => ({ events: [], queued: true }))
          : held
          ? await backend.changeHeldQueue!(tab.id, { type: "enqueue", text, images, ...(stored?.length ? { files: stored } : {}), sendNow: route === "interrupt" && !waitsForLimit.current })
          : await (files?.length
            ? backend.send(tab.id, text, images, { pressedAt, files, ...(carriesHandoff ? { handoff: true } : {}) })
            : local
              ? backend.send(tab.id, text, images, { pressedAt })
              : carriesHandoff
                ? backend.send(tab.id, text, images, { handoff: true })
                : backend.send(tab.id, text, images));
        const answeredAt = Date.now();
        if (carriesHandoff) releaseHandoff(tab.id);
        settle(out);
        const seq = out.events.find((ev) => ev.payload.type === "user_message")?.seq;
        if (local && seq != null) {
          afterPaint(() => void agentApi.reportSendShown(backend.logSessionId, tab.id, seq, { pressedAt, drawnAt, answeredAt, shownAt: Date.now() }).catch(() => {}));
        }
        // Interactive CLI commands (/mcp, /agents, /hooks, /memory, /permissions, /plugins) open a TUI screen (PRO-211).
        const interactiveCmd = local && ptyFirst && !images.length && !files?.length ? terminalViewSlashCommand(text) : null;
        if (interactiveCmd) {
          setTerminalCommand(interactiveCmd);
          void enterTerminalView(session, tab);
        }
      } catch (e) {
        // The composer owns the rejected send and restores its draft.
        // The local runtime publishes Waiting with a recovery when the turn itself needs attention.
        if (!local) {
          setError(commandError(e));
          if (!backend.changeHeldQueue || route === "now") backend.setTabStatus(tab.id, "waiting");
        }
        throw e;
      }
    },
    [backend, local, optimistic, ptyFirst, session, tab, followUps, sendScope, setError, carryHandoff, autoPrProject, autoPrPlace, sendPlanFeedback],
  );
  const handleCompact = useCallback(() => {
    // A cloud or machine tab's `send` says why itself; a local tab's leaves it to the composer, which did not send this.
    send("/compact", []).catch((e) => { if (local) setError(actionFailure(e, "Couldn’t compact the conversation. Try again.")); });
  }, [send, local, setError]);

  // Explicit mid-turn dispatch from `TurnTrackPill` (`Queue` | `Steer` | `Interrupt`, PRO-611).
  const sendWithTrack = useCallback(
    async (track: TurnTrackMode, text: string, images: ImageInput[], files?: FileInput[]) => {
      if (blockedRef.current) throw new Error(blockedRef.current);
      // The history a switch held goes with the first message, whichever way it is sent.
      const carried = carryHandoff(text, images.length > 0 || !!files?.length);
      if (carried.carried) {
        await send(text, images, false, files);
        return;
      }
      const planAsk = openPlanAskRef.current;
      if (planAsk && text.trim() && !images.length && !files?.length) {
        await sendPlanFeedback(planAsk.requestId, text.trim());
        return;
      }
      currentLogin.current.cancelled = true;
      setLoginPending(null);
      setError(null);
      clearComposerSendError(sendScope);
      clearTabViewError(tab.id);
      setBusyRefused(null);
      setStopped(false);

      // Local structured Codex accepts image input on turn/steer. The
      // remote steer RPC still accepts only text.
      const canSteerImages = local && tab.transport === "structuredStdio" && tab.harness === "codex" && backend.caps.images;
      if (
        track === "steer"
        && backend.caps.steer
        && (!images.length || canSteerImages)
        && !files?.length
        && !/^\s*[/!]/.test(text)
        && goalCommand(text) === null
      ) {
        if (local) {
          const pressedAt = Date.now();
          let drawnAt: number | undefined;
          afterPaint(() => { drawnAt = Date.now(); });
          const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
          const out = await backend.send(tab.id, text, images, { pressedAt });
          const answeredAt = Date.now();
          settle(out);
          const seq = out.events.find((ev) => ev.payload.type === "user_message")?.seq;
          if (seq != null) {
            afterPaint(() => void agentApi.reportSendShown(backend.logSessionId, tab.id, seq, { pressedAt, drawnAt, answeredAt, shownAt: Date.now() }).catch(() => {}));
          }
          return;
        }
        await backend.steer(tab.id, text);
        return;
      }

      if (backend.changeHeldQueue && (!files?.length || backend.storeFiles)) {
        const stored = files?.length && backend.storeFiles ? await backend.storeFiles(files) : undefined;
        const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
        const out = await backend.changeHeldQueue(tab.id, {
          type: "enqueue",
          text,
          images,
          ...(stored?.length ? { files: stored } : {}),
          sendNow: track === "interrupt",
        });
        settle(out);
        return;
      }

      if (!local && track === "interrupt" && files?.length && backend.caps.interrupt) {
        await backend.interrupt(tab.id).catch(() => undefined);
      }

      await send(text, images, track === "interrupt", files);
    },
    [backend, local, tab.id, tab.harness, tab.transport, send, sendScope, setError, carryHandoff, sendPlanFeedback],
  );

  const openRemoteAgentTab = useCallback(async (params: { agent: string; model?: string; effort?: string | null; mode?: string; replaceTabId?: string }): Promise<string | null> => {
    const parsedCloud = parseCloudWorkspaceKey(backend.key);
    let client = backend.modelClient;
    let wakeLease: Awaited<ReturnType<typeof retainCloudConnection>> | null = null;
    try {
      if ((!client || client.connection.state !== "connected") && parsedCloud) {
        wakeLease = await retainCloudConnection({ orgId: parsedCloud.orgId, workspaceId: parsedCloud.workspaceId }, "wake");
        client = await waitCloudConnected(wakeLease, 30_000);
      }
      const canAdd =
        !!client &&
        client.connection.state === "connected" &&
        client.hasCapability("session/2") &&
        (!shared?.you || shared.you.listed === false || shared.you.role === "manager");
      if (!client || !canAdd) return null;
      const nativeCodex = (await experimental.nativeCodexFor(params.agent)) || undefined;
      const added = await client.addSessionTab(backend.logSessionId, {
        agent: params.agent,
        model: params.model || undefined,
        effort: params.effort ?? undefined,
        mode: params.mode || undefined,
        nativeCodex,
      });
      const machineParsed = parsedCloud ? null : parseMachineKey(backend.key);
      const scope = parsedCloud
        ? { organizationId: parsedCloud.orgId, workspaceId: parsedCloud.workspaceId }
        : machineParsed
          ? machineAgentScope(machineParsed.machineId)
          : null;
      if (scope) {
        if (added.tab) applyLiveTab(scope, added.tab);
        else void syncLiveTabs(scope, client).catch(() => undefined);
      }
      if (params.replaceTabId && added.tabId) moveComposer(added.tabId);
      selectSessionTab(backend.key, { kind: "agent", id: added.tabId });
      // An empty tab switched to another agent is replaced, not left behind (P6).
      if (scope && params.replaceTabId) await closeCloudAgentTab(scope, params.replaceTabId, client).catch(() => undefined);
      return added.tabId;
    } finally {
      wakeLease?.release();
    }
  }, [backend.key, backend.logSessionId, backend.modelClient, moveComposer, shared?.you]);

  // TerminalX app slash commands (/clear, /restart, /plan, /compact, /fast, /add-dir) (PRO-211).
  // Words after /plan and /restart are a message: the composer sends them (`send`) once the command is done. It has
  // cleared its box by then, so a command that fails puts them back.
  const handleAppSlashCommand = useCallback(async (command: AppSlashCommandName, args: string): Promise<boolean | { send: string }> => {
    const message = args.trim();
    const giveBack = () => { if (message) returnToDraft(tab.id, `/${command} ${message}`); };
    if (blockedRef.current || optimistic) return false;
    if (!local && !backend.caps.write) return false;
    if (command === "clear") {
      const mode = tab.permissionMode === MODE_SET_IN_TERMINAL ? getPrefs().lastMode : tab.permissionMode;
      if (local) {
        try {
          const added = await addTab(session.id, tab.harness, tab.model, tab.effort ?? null, mode);
          if (message) returnToDraft(added.id, message);
        } catch (e) {
          giveBack();
          setError(actionFailure(e, "Couldn’t open a new tab. Try again."));
        }
        return true;
      }
      try {
        const added = await openRemoteAgentTab({
          agent: tab.harness,
          model: tab.model,
          effort: tab.effort ?? null,
          mode,
        });
        if (added && message) returnToDraft(added, message);
        return Boolean(added);
      } catch (e) {
        giveBack();
        setError(commandError(e));
        return true;
      }
    }
    if (command === "restart") {
      if (byHand) return false;
      if (gate && !gate.mayStop) {
        giveBack();
        setError(STOP_REFUSED);
        return true;
      }
      try {
        await backend.stop(tab.id);
        if (local) await startTabAgent(session, tab);
        if (message) return { send: message };
      } catch (e) {
        giveBack();
        setError(local ? actionFailure(e, "Couldn’t restart the session. Try again.") : commandError(e));
      }
      return true;
    }
    if (command === "plan") {
      if (gate && !gate.mayConfigure) {
        giveBack();
        return true;
      }
      try {
        await backend.setPermissionMode(tab.id, "plan");
        if (message) return { send: message };
      } catch (e) {
        giveBack();
        setError(local ? actionFailure(e, "Couldn’t change the permission mode. Try again.") : commandError(e));
      }
      return true;
    }
    if (command === "fast") {
      if (gate && !gate.mayConfigure) {
        giveBack();
        return true;
      }
      if (tab.harness !== "claude" || !backend.setFastMode) return false;
      const arg = args.trim().toLowerCase();
      const next = arg === "on" ? true : arg === "off" ? false : !(tab.fastMode === true);
      try {
        await backend.setFastMode(tab.id, next);
      } catch (e) {
        giveBack();
        setError(local ? actionFailure(e, "Couldn’t change Fast mode. Try again.") : commandError(e));
      }
      return true;
    }
    if (command === "add-dir") {
      if (!local) return false;
      if (args.trim()) {
        try {
          await filesApi.addTabDirectory(session.id, tab.id, args.trim());
        } catch (e) {
          giveBack();
          setError(errorMessage(e));
        }
      } else {
        setLinkDirOpen(true);
      }
      return true;
    }
    return false;
  }, [backend, byHand, gate, local, openRemoteAgentTab, optimistic, session, tab, setError]);

  const sessionShells = useMemo(
    () => (local ? terms.panes.filter((p) => p.sessionId === session.id && !p.hidden && !p.owned) : []),
    [local, terms.panes, session.id],
  );
  const mentionExtras = useMemo(
    () => (local ? {
      shells: sessionShells,
      onDumpTerminal: (shellPaneId: string) => filesApi.dumpTerminalOutput(session.id, tab.id, shellPaneId, 400),
      onNewTerminal: () => { void runTerminalOpen(session.id, () => openTerminal(session.id, session.cwd)); },
      onOpenLinkDirectory: () => setLinkDirOpen(true),
      onRemoveDirectory: (dir: string) => {
        void filesApi.removeTabDirectory(session.id, tab.id, dir).catch((e) => setError(errorMessage(e)));
      },
    } : undefined),
    [local, sessionShells, session.id, session.cwd, tab.id, setError],
  );
  // The message being sent, until its own event is in the conversation: the
  // runtime's broadcast of it can come before its answer to the send.
  const pendingMessage = sendState.pending?.message ?? null;
  const sending = useMemo(
    () => (pendingMessage && !readOnly && !hasArrived(view.events(), pendingMessage) ? pendingMessage : null),
    [pendingMessage, view, eventVersion, readOnly],
  );
  // "Copy link to turn" (G29): app link for local tabs; workspace web link with session/tab/turn for cloud tabs.
  const turnLinkFor = useMemo(() => {
    if (local) return (turnKey: string) => tabLinkFor(session.id, tab.id, turnKey);
    const parsed = parseCloudWorkspaceKey(session.id);
    if (!parsed?.sessionId) return undefined;
    const item = findCloudWorkspace(getCloudCatalog(), parsed.orgId, parsed.workspaceId);
    if (!item) return undefined;
    const orgSlug = getAccount().status.organizations?.find((org) => org.id === item.workspace.orgId)?.slug;
    if (!cloudSessionWebUrl(item.workspace, orgSlug, { session: parsed.sessionId, tab: tab.id })) return undefined;
    return (turnKey: string) => {
      const url = cloudSessionWebUrl(item.workspace, orgSlug, { session: parsed.sessionId!, tab: tab.id, turn: turnKey });
      if (!url) return Promise.reject(new Error("Refresh this VM to get its link."));
      return Promise.resolve(url);
    };
  }, [local, session.id, tab.id]);
  const cancelPendingSend = useCallback(() => {
    const pendingOp = sendState.pending;
    if (!pendingOp) return;
    cancelComposerSend(sendScope, pendingOp, tab.id);
  }, [sendScope, sendState.pending, tab.id]);

  // A message the agent dropped unanswered (#722) goes again as a new message, as it was sent, images and all.
  // Like a recovery, it is sent through the backend: a failure must not land in the composer's draft.
  // Answers whether it was sent. Asked again while it is on its way, it is the same send.
  const resends = useRef(new Map<string, Promise<boolean>>());
  const sendAgain = useCallback(
    (seq: number): Promise<boolean> => {
      if (blockedRef.current || !backend.resendMessage) {
        actions.rejected("send_again", blockedRef.current ? "blocked" : "unavailable", "chat");
        return Promise.resolve(false);
      }
      const key = `${tab.id}:${seq}`;
      const underWay = resends.current.get(key);
      if (underWay) return underWay;
      setError(null);
      setBusyRefused(null);
      const done = actions.start("send_again", "chat");
      const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
      const sent = backend.resendMessage(tab.id, seq).then((out) => {
        setStopped(false);
        settle(out);
        done("ok");
        return true;
      }, (e) => {
        refused(e);
        done("failed", failure(e));
        return false;
      }).finally(() => resends.current.delete(key));
      resends.current.set(key, sent);
      return sent;
    },
    [backend, tab.id, actions],
  );

  // The provider interrupts and delivers its own queue; acceptance updates the transcript.
  const sendQueuedNow = useCallback(
    (seq: number) => {
      setError(null);
      backend.sendQueuedNow?.(tab.id, seq).catch((e) => setError(local ? actionFailure(e, "Couldn’t send the queued message right now. Try again.") : commandError(e)));
    },
    [backend, local, tab.id],
  );

  // The newest event when the last interrupt was sent. Until a turn has ended
  // after it, the agent has not answered: the tab is still working on the turn
  // Escape was meant for.
  const [interruptedAt, setInterruptedAt] = useState<number | null>(null);
  useEffect(() => {
    if (!live) setInterruptedAt(null);
  }, [live]);
  const interrupts = backend.caps.interrupt;
  const unanswered = useMemo(
    () => interrupts && live && interruptUnanswered(log.events, interruptedAt),
    [interrupts, live, interruptedAt, log.events, log.version],
  );

  // Escape, as the agent's own screen takes it (#427): the turn is
  // interrupted and the agent's process stays, so nothing here is closed,
  // settled or resumed. The turn shows as stopped when the agent says so.
  const interrupt = useCallback(() => {
    if (gate && !gate.mayStop) {
      actions.rejected("interrupt", "blocked", "chat");
      setError(STOP_REFUSED);
      return;
    }
    // Read now, not at the last render: the turn this is for may have ended since.
    const events = getTabLog(backend.logSessionId, tab.id).events;
    setInterruptedAt(events.length ? events[events.length - 1].seq : 0);
    const done = actions.start("interrupt", "chat");
    void backend.interrupt(tab.id).then(() => done("ok"), (e) => {
      setError(local ? actionFailure(e, "Couldn’t interrupt the turn. Try again.") : commandError(e));
      done("failed", failure(e));
    });
  }, [backend, local, tab.id, gate?.mayStop, actions]);

  // The hard stop: the agent's process is ended and the banner offers to resume.
  // `surface`: where it was pressed, for the tab's recovery incidents (#815).
  const stop = useCallback((surface: Surface = "chat") => {
    if (gate && !gate.mayStop) {
      actions.rejected("stop", "blocked", surface);
      setError(STOP_REFUSED);
      return;
    }
    const incident = currentLogin.current;
    abortIncidentAttempt(incident);
    setLoginPending(null);
    setInlineSignIn(null);
    if (recoveryLock.current) {
      incident.cancelled = true;
      actions.rejected("stop", "in_progress", surface);
      return;
    }
    incident.paused = true;
    recoveryLock.current = true;
    setRecovering(true);
    const done = actions.start("stop", surface);
    void backend.stop(tab.id).then(() => {
      incident.cancelled = true;
      backend.setTabStatus(tab.id, "idle");
      // A queued cloud stop ends the turn on the runtime; there is nothing local to resume.
      if (backend.caps.recovery) setStopped(true);
      setError(null);
      setBusyRefused(null);
      clearComposerSendError(sendScope);
      clearTabViewError(tab.id);
      done("ok");
    }).catch((e) => {
      setError(local ? "Couldn’t confirm that the session stopped. Try Stop session again." : commandError(e));
      done("failed", failure(e));
    }).finally(() => {
      incident.paused = false;
      recoveryLock.current = false;
      setRecovering(false);
    });
  }, [backend, local, tab.id, gate?.mayStop, sendScope, actions]);

  // A failed send or recovery's error, said as a warning; native Codex still on its turn
  // refused the request instead (#815), which the composer says without raising anything.
  function refused(e: unknown) {
    if (local && requestRefusalNotice(e)) setBusyRefused(requestRefusalNotice(e));
    else {
      const kind = classifyRecovery(String(e));
      setBusyRefused(null);
      setError(RECOVERY_MESSAGES[kind], kind);
    }
  }
  // What a failed action's result says of its error: the warning it would be, never its words.
  function failure(e: unknown): { errorKind?: RecoveryKind } {
    return local && requestRefusalNotice(e) ? {} : { errorKind: classifyRecovery(String(e)) };
  }

  // One recovery at a time. It sends through the backend, not the composer's
  // `send`, whose failure would write the message into an empty draft. A
  // second press while one runs is told as rejected (#815).
  const recover = async (action: RecoveryAction, surface: Surface, sendRecovery: () => Promise<Awaited<ReturnType<SessionBackend["send"]>> | null>) => {
    if (recoveryLock.current) {
      actions.rejected(action, "in_progress", surface);
      return;
    }
    recoveryLock.current = true;
    setRecovering(true);
    const done = actions.start(action, surface);
    try {
      const out = await sendRecovery();
      if (!out) { done("cancelled"); return; }
      setStopped(false);
      for (const ev of out.events) applyEvent(ev);
      setError(null);
      setBusyRefused(null);
      clearComposerSendError(sendScope);
      clearTabViewError(tab.id);
      done("ok");
      // Recovery never touches the unsent composer draft or attachments.
    } catch (e) {
      refused(e);
      done("failed", failure(e));
    }
    finally { recoveryLock.current = false; setRecovering(false); }
  };

  // `effort`: a favourite's own effort, kept when the recovery switches model (G22).
  const retry = (model?: string, surface: Surface = "banner", effort?: string | null) => {
    if (!model && recovery === "signed_out" && signInAgent && !loginIncident.cancelled) return requestSignIn();
    cancelLogin();
    // The limit was the other model's: what waited for it follows this turn. A queue the person holds stays held.
    const letGo = !!model && heldQueue.items.length > 0 && !heldQueue.paused && heldQueue.waitsForLimit?.until !== undefined;
    return recover(model ? "choose_model" : "retry", surface, async () => {
      // Await confirmed local exit before starting a replacement. Remote
      // outcomes remain unknown and the continuation asks to verify them.
      await backend.stop(tab.id);
      if (model) {
        await backend.setModel(tab.id, model);
        if (effort !== undefined) await backend.setEffort(tab.id, effort);
        backend.patchTab(tab.id, { model, ...(effort !== undefined ? { effort } : {}) });
      }
      const out = await backend.send(tab.id, RECOVERY_PROMPT, []);
      // The stop above paused the queue. Refused, it stays so, and shows Resume.
      if (letGo) await changeHeldQueue({ type: "pause", paused: false }).catch(() => {});
      return out;
    });
  };

  // The agent carries on in the same conversation (#665). Nothing is stopped: a
  // send starts an agent whose process has gone, and one still running takes it as its next turn.
  const sendContinue = (surface: Surface = "banner") => {
    if (recovery === "signed_out" && signInAgent && !loginIncident.cancelled) return requestSignIn();
    cancelLogin();
    return recover("continue_here", surface, () => backend.send(tab.id, CONTINUE_PROMPT, []));
  };

  // The agent never received the last prompt (#663): it goes again as it was sent, images and all.
  const resend = async () => {
    if (recoveryLock.current || !backend.resendUnsent) {
      actions.rejected("resend", recoveryLock.current ? "in_progress" : "unavailable");
      return;
    }
    recoveryLock.current = true;
    setRecovering(true);
    const done = actions.start("resend");
    try {
      const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
      const out = await backend.resendUnsent(tab.id);
      setStopped(false);
      settle(out);
      setError(null);
      setBusyRefused(null);
      done("ok");
    } catch (e) {
      refused(e);
      done("failed", failure(e));
    }
    finally { recoveryLock.current = false; setRecovering(false); }
  };

  // Editors, dialogs and pickers own Escape before the agent does, and with nothing running the key is nobody's.
  // So does an edit open in the chat (a held follow-up's, PRO-380): `data-owns-escape` on it says so.
  const takesKey = () => live && !hasEscapeOverlay() && !document.activeElement?.closest(".editor-pane, [data-owns-escape]");
  // The chat's Escape is the agent's Escape. In the terminal view (local or cloud) the action is not bound at all:
  // there the key is typed into the agent's own screen, like every other key.
  useShortcut("session.interrupt", () => (takesKey() ? (actions.pressedWith("shortcut"), interrupt(), true) : false), {
    enabled: focused && active && !continuationOpen && !terminalMode && interrupts,
  });
  // A model or effort picked in a local chat is remembered for new chats.
  const rememberLocalLaunch = useCallback((agent: string, patch: { model?: string; effort?: string | null }) => {
    if (!local) return;
    const savedAgent = baseLocalHarness(agent);
    const currentPrefs = getPrefs();
    const nextEffort = { ...currentPrefs.lastEffort };
    if ("effort" in patch) {
      if (patch.effort) nextEffort[savedAgent] = patch.effort;
      else delete nextEffort[savedAgent];
    }
    setPrefs({
      lastAgent: savedAgent,
      lastAgentChosen: true,
      ...(patch.model !== undefined ? { lastModel: { ...currentPrefs.lastModel, [savedAgent]: patch.model } } : {}),
      ...("effort" in patch ? { lastEffort: nextEffort } : {}),
    });
  }, [local]);

  const retryRef = useRef(retry);
  retryRef.current = retry;
  // What cannot be changed from the chat for a CLI the reader started by hand, and why: said under the pickers too,
  // since a disabled picker's own reason is only a tooltip.
  const handLock = useMemo(() => byHandLock(tab, agentLabel), [tab, agentLabel]);

  const [pendingCrossAgentSwitch, setPendingCrossAgentSwitch] = useState<{
    provider: string;
    model: string;
    effort: string | null;
    fast: boolean;
  } | null>(null);
  const [crossAgentBusy, setCrossAgentBusy] = useState(false);
  const [crossAgentWaking, setCrossAgentWaking] = useState(false);
  const [crossAgentBusyAction, setCrossAgentBusyAction] = useState<"continue" | "new-tab" | null>(null);
  const [crossAgentError, setCrossAgentError] = useState<string | null>(null);
  const crossAgentRequestIdRef = useRef<string | null>(null);
  const crossAgentLaunchedRef = useRef<Launched | undefined>(undefined);

  const crossAgentBusyRef = useRef(false);

  // The turn a handoff came with: not always the first, as a command may go before it.
  const handoffTurnPrompt = useMemo(
    () => transcript.turns.find((turn) => turn.prompt && parseContinuationPrompt(turn.prompt.text))?.prompt?.text,
    [transcript.turns],
  );

  type CrossAgentTarget = NonNullable<typeof pendingCrossAgentSwitch>;
  /**
   * Continue this chat in another agent, in this session, with all of its context: the session's whole history where
   * the runtime lists it, else the complete transcript, else the recent capture. Returns why it did not start, or
   * null once it has.
   */
  const runCrossAgentSwitch = useCallback(async (target: CrossAgentTarget): Promise<string | null> => {
    const mode = pickerMode(tab.permissionMode)?.id ?? getPrefs().lastMode;
    try {
      if (local) {
        rememberLocalLaunch(target.provider, { model: target.model, effort: target.effort });
        // A history held here that no message has carried yet (only a command was sent) goes on as it is.
        let prompt = handoffTurnPrompt ? undefined : pendingHandoff(tab.id);
        if (!prompt) {
          const ctx = await agentApi.prepareContinuation(session.id, tab.id);
          // Full wherever the history can be read in full; a session's history is read in full either way.
          const effectiveMode: ContextMode = ctx.transcriptPath || ctx.conversation?.trim() ? "full" : "focused";
          const crossesVendorCloud = isVendorCloudHarness(tab.harness) || isVendorCloudHarness(target.provider);
          prompt = continuationPrompt(ctx, effectiveMode, undefined, crossesVendorCloud ? { vendorCloud: true } : undefined);
        }
        // The switch opens the new agent's tab and waits: the history goes with the reader's next message,
        // in one turn, so nothing runs (or is spent) before they ask.
        const created = crossAgentLaunchedRef.current?.tab ?? await addTab(session.id, target.provider, target.model, target.effort, mode);
        if (!created?.id) return "The new agent's tab could not be opened.";
        crossAgentLaunchedRef.current = undefined;
        holdHandoff(created.id, prompt);
        moveComposer(created.id);
        if (target.provider === "claude" && target.fast && backend.setFastMode) {
          void backend.setFastMode(created.id, true).catch((e) => setError(actionFailure(e, "Couldn’t enable Fast mode. Try again.")));
        }
        return null;
      }
      if (handoff) {
        // A2: Defer cloud handoff via holdHandoff + carryHandoff (matching local) so history goes with the user's next message.
        let prompt = handoffTurnPrompt ? undefined : pendingHandoff(tab.id);
        if (!prompt) {
          const ctx = await handoff.context(tab.id);
          // Full wherever the history can be read in full; a session's history is read in full either way.
          const effectiveMode: ContextMode = ctx.transcriptPath || ctx.conversation?.trim() ? "full" : "focused";
          const crossesVendorCloud = isVendorCloudHarness(tab.harness) || isVendorCloudHarness(target.provider);
          prompt = continuationPrompt(ctx, effectiveMode, undefined, crossesVendorCloud ? { vendorCloud: true } : undefined);
        }
        const addedTabId = await openRemoteAgentTab({
          agent: target.provider,
          model: target.model || undefined,
          effort: target.effort,
          mode,
        });
        if (addedTabId) {
          crossAgentRequestIdRef.current = null;
          holdHandoff(addedTabId, prompt);
          moveComposer(addedTabId);
          return null;
        }
        if (!crossAgentRequestIdRef.current) {
          crossAgentRequestIdRef.current = `handoff-${crypto.randomUUID()}`;
        }
        const opened = await handoff.open({
          agent: target.provider,
          model: target.model || undefined,
          effort: target.effort,
          mode,
          prompt,
          requestId: crossAgentRequestIdRef.current,
        });
        if (opened.startError) return opened.startError;
        crossAgentRequestIdRef.current = null;
        moveComposer(opened.tabId);
        return null;
      }
      return "This workspace is disconnected. Reconnect and try again.";
    } catch (e) {
      return errorMessage(e);
    }
  }, [backend, handoff, handoffTurnPrompt, local, moveComposer, openRemoteAgentTab, rememberLocalLaunch, session.id, setError, tab.harness, tab.id, tab.permissionMode]);

  /** The switch dialog's Continue: shown only when a switch could not start, so this is its retry. */
  const continueCrossAgentDirect = useCallback(async () => {
    const target = pendingCrossAgentSwitch;
    if (!target || crossAgentBusyRef.current) return;
    crossAgentBusyRef.current = true;
    setCrossAgentBusy(true);
    setCrossAgentBusyAction("continue");
    setCrossAgentWaking(!local && (!backend.modelClient || backend.modelClient.connection.state !== "connected"));
    setCrossAgentError(null);
    const failed = await runCrossAgentSwitch(target);
    crossAgentBusyRef.current = false;
    setCrossAgentBusy(false);
    setCrossAgentWaking(false);
    setCrossAgentBusyAction(null);
    if (failed) setCrossAgentError(failed);
    else setPendingCrossAgentSwitch(null);
  }, [backend.modelClient, local, pendingCrossAgentSwitch, runCrossAgentSwitch]);

  const openCrossAgentTab = useCallback(
    async (
      target: { provider: string; model: string; effort: string | null; fast: boolean },
      replaceEmptyTab: boolean,
    ): Promise<string | null> => {
      const mode = pickerMode(tab.permissionMode)?.id ?? getPrefs().lastMode;
      // A tab with no turns can still hold the history of an earlier switch, waiting for the first message.
      const carryHistory = replaceEmptyTab ? pendingHandoff(tab.id) : undefined;
      try {
        if (local) {
          rememberLocalLaunch(target.provider, { model: target.model, effort: target.effort });
          const created = await addTab(session.id, target.provider, target.model, target.effort, mode);
          // Before the old tab is removed: what is held for a tab goes with it.
          if (carryHistory && created?.id) holdHandoff(created.id, carryHistory);
          if (target.provider === "claude" && target.fast && backend.setFastMode && created?.id) {
            void backend.setFastMode(created.id, true).catch((e) => setError(actionFailure(e, "Couldn’t enable Fast mode. Try again.")));
          }
          if (replaceEmptyTab && created?.id) {
            moveComposer(created.id);
            void removeTab(session.id, tab.id).catch(() => {});
          }
          return null;
        } else {
          const openedId = await openRemoteAgentTab({
            agent: target.provider,
            model: target.model,
            effort: target.effort,
            mode,
            // A remote tab with no conversation yet is replaced too, not left behind empty.
            ...(replaceEmptyTab ? { replaceTabId: tab.id } : {}),
          });
          if (!openedId) {
            const msg = `Cannot switch to ${providerDisplayName(target.provider)} in this remote workspace.`;
            setError(msg);
            return msg;
          }
          if (carryHistory) holdHandoff(openedId, carryHistory);
          return null;
        }
      } catch (e) {
        const msg = local ? actionFailure(e, "Couldn’t switch agents. Try again.") : commandError(e);
        setError(msg);
        return msg;
      }
    },
    [backend, local, moveComposer, openRemoteAgentTab, rememberLocalLaunch, session.id, tab.id, tab.permissionMode],
  );

  // A favourite or shortcut that cannot apply says why, rather than doing nothing.
  const refuseSwitch = useCallback((req: ModelSwitchRequest, why: string) => {
    const provider = req.provider.trim().toLowerCase();
    const label = req.model ? modelLabel(provider, req.model) : providerDisplayName(provider);
    const effort = req.effort ? ` ${EFFORT_LABEL[req.effort] ?? req.effort}` : "";
    showError(`Couldn't switch to ${label}${effort}`, why, { key: `model-switch-refused:${tab.id}`, tone: "warning", title: "Model not changed" });
  }, [tab.id]);
  const switchBlocker = useCallback((): string | null => {
    if (blockedRef.current) return blockedRef.current;
    if (optimistic) return "This session is still being created. Try again in a moment.";
    if (readOnly) return "This tab is read-only here, so its model can't change.";
    if (!local && !backend.caps.write) return backend.readOnlyReason ?? "This session is read-only here, so its model can't change.";
    if (gate && !gate.mayConfigure) return "Only the person driving this session can change its model.";
    return null;
  }, [backend.caps.write, backend.readOnlyReason, gate, local, optimistic, readOnly]);

  // Unified model switch handler (P6 / P7 / P8):
  // - same agent: switches model/effort/fast live;
  // - another agent on a tab with history (or a turn running, or a history not read yet): continues the chat in it
  //   here at once; asks only when that cannot be done or did not start (retry, or a new empty tab);
  // - another agent on a tab with no turns yet: replaces the empty tab in place, local or remote.
  const switchModel = useCallback(
    async (req: ModelSwitchRequest) => {
      const blocker = switchBlocker();
      if (blocker) {
        refuseSwitch(req, blocker);
        return;
      }
      const provider = req.provider.trim().toLowerCase();
      if (!provider) return;
      if (isBotSession && !BOT_SUPPORTED_HARNESSES.has(provider)) {
        const why = `${providerDisplayName(provider)} cannot run in a bot session. Choose Claude Code, Codex, or Antigravity.`;
        setError(why);
        refuseSwitch(req, why);
        return;
      }
      const currentProvider = tab.harness.trim().toLowerCase();
      if (provider === currentProvider) {
        const targetModelInfo = models.find((m) => m.id === req.model);
        if (handLock.model) {
          refuseSwitch(req, handLock.model);
          return;
        }
        if (!req.model && !targetModelInfo?.isDefault) return;
        rememberLocalLaunch(provider, { model: req.model, effort: req.effort ?? null });
        if (recovery) {
          await retryRef.current(req.model, "chat", req.effort ?? null);
          return;
        }
        const supportsEffort = targetModelInfo
          ? targetModelInfo.efforts.length > 0
          : models.some((m) => m.efforts.length > 0) || provider === "claude" || provider === "codex";
        let modelUpdated = false;
        try {
          if (req.model !== tab.model) {
            await backend.setModel(tab.id, req.model);
            modelUpdated = true;
          }
        } catch (e) {
          setError(local ? actionFailure(e, "Couldn’t change the model. Try again.") : commandError(e));
          return;
        }
        const nextEffort = req.effort ?? null;
        if (nextEffort !== (tab.effort ?? null) && (nextEffort === null || supportsEffort)) {
          try {
            await backend.setEffort(tab.id, nextEffort);
          } catch (e) {
            if (!modelUpdated || !/no effort setting/i.test(String(e))) {
              setError(local ? actionFailure(e, "Couldn’t change the reasoning effort. Try again.") : commandError(e));
            }
          }
        }
        if (
          provider === "claude" &&
          backend.setFastMode &&
          req.fast !== undefined &&
          req.fast !== (tab.fastMode === true)
        ) {
          try {
            await backend.setFastMode(tab.id, req.fast);
          } catch (e) {
            setError(local ? actionFailure(e, "Couldn’t change Fast mode. Try again.") : commandError(e));
          }
        }
        return;
      }

      if (local) {
        const lookupProvider = baseLocalHarness(provider);
        if (isVendorCloudHarness(provider) && !vendorCloudSupportedOnHost()) {
          setError("Cloud chats are currently available on macOS and Linux.");
          return;
        }
        if (!harnesses.some((h) => h.id.trim().toLowerCase() === lookupProvider && h.available)) {
          setError(`${providerDisplayName(lookupProvider)} is not installed or available on this computer.`);
          return;
        }
      } else if (runtimeAgents !== null && runtimeAgents.length > 0) {
        const lookupProvider = baseLocalHarness(provider);
        const agentEntry = runtimeAgents.find((a) => a.id.trim().toLowerCase() === lookupProvider);
        if (!agentEntry) {
          const why = `${providerDisplayName(lookupProvider)} is not installed or available on this workspace.`;
          setError(why);
          refuseSwitch(req, why);
          return;
        }
        if (isVendorCloudHarness(provider) && !agentEntry.vendorCloud) {
          const why = "Cloud chats require an updated macOS or Linux runtime on this host.";
          setError(why);
          refuseSwitch(req, why);
          return;
        }
      }

      const catalog = local ? allLocalModels : (runtimeModels?.models ?? []);
      const modelLookupProvider = provider === CLAUDE_CLOUD_HARNESS ? "" : baseLocalHarness(provider);
      const providerModels = modelLookupProvider
        ? catalog.filter((m) => m.harness?.trim().toLowerCase() === modelLookupProvider)
        : [];
      const targetModelInfo = req.model
        ? providerModels.find((m) => m.id === req.model)
        : (providerModels.find((m) => m.isDefault) ?? providerModels[0]);
      const targetModel = provider === CLAUDE_CLOUD_HARNESS ? "" : (req.model || targetModelInfo?.id || "");
      const targetEffort =
        provider === CLAUDE_CLOUD_HARNESS || (targetModelInfo && targetModelInfo.efforts.length === 0)
          ? null
          : (req.effort ?? null);

      const target = {
        provider,
        model: targetModel,
        effort: targetEffort,
        fast: provider === "claude" && req.fast === true,
      };

      if (crossAgentBusyRef.current) return;
      // Nothing on screen is not nothing said: a chat still loading, one that could not be read, or one whose first
      // message is on its way is never replaced.
      let mayHoldMessages = transcript.turns.length > 0 || live || !!sending || !!backend.outbox?.entries(tab.id).length;
      if (!mayHoldMessages && local) {
        // A local history is read in a moment, so what it holds is known before anything is decided.
        crossAgentBusyRef.current = true;
        await loadTab(backend.logSessionId, tab.id).catch(() => {});
        crossAgentBusyRef.current = false;
        const read = getTabLog(backend.logSessionId, tab.id);
        mayHoldMessages = !read.loaded || !!read.loadError || buildTranscript(read.events, false).turns.length > 0;
      } else if (!mayHoldMessages) {
        mayHoldMessages = tab.hasMessages === true || (tab.hasMessages !== false && (tab.historyRead === false || !!backend.historyError?.(tab.id)));
      }
      if (mayHoldMessages) {
        setCrossAgentError(null);
        crossAgentRequestIdRef.current = null;
        crossAgentLaunchedRef.current = undefined;
        // Picking the agent is the choice: the chat continues in it here, with its recent context.
        // Only when that cannot be done, or did not start, is there anything to ask.
        if (local ? mayHandOff : !!handoff) {
          crossAgentBusyRef.current = true;
          setCrossAgentBusy(true);
          const failed = await runCrossAgentSwitch(target);
          crossAgentBusyRef.current = false;
          setCrossAgentBusy(false);
          if (!failed) return;
          setCrossAgentError(failed);
        }
        setPendingCrossAgentSwitch(target);
        return;
      }
      await openCrossAgentTab(target, true);
    },
    [
      allLocalModels,
      backend,
      handLock.model,
      handoff,
      harnesses,
      isBotSession,
      live,
      local,
      mayHandOff,
      models,
      openCrossAgentTab,
      recovery,
      refuseSwitch,
      rememberLocalLaunch,
      runCrossAgentSwitch,
      runtimeAgents,
      runtimeModels,
      switchBlocker,
      tab.effort,
      tab.fastMode,
      tab.harness,
      tab.hasMessages,
      tab.historyRead,
      tab.id,
      tab.model,
      sending,
      transcript.turns.length,
    ],
  );

  const addToChat = useCallback((text: string) => { appendToDraftAndFocus(tab.id, text); }, [tab.id]);
  const applyFavouriteByIndex = useCallback(
    (index: number) => {
      const fav = getFavourites()[index];
      if (fav) {
        void switchModel({
          provider: fav.provider,
          model: fav.model,
          effort: fav.effort,
          fast: fav.fast,
          source: "shortcut",
        });
        return true;
      }
      const slotNumber = (index + 1) as LoadoutSlotIndex;
      const loadout = getModelLoadoutSlot(slotNumber);
      if (!loadout) {
        sayNoFavourite(index);
        return true;
      }
      void switchModel({
        provider: loadout.provider,
        model: loadout.model,
        effort: loadout.effort,
        fast: false,
        source: "shortcut",
      });
      return true;
    },
    [switchModel],
  );

  const canConfigureTab = !optimistic && !readOnly && !gate?.blocked && (!gate || gate.mayConfigure) && (backend.caps.write || !!backend.sendHeldReason);
  const canAppSlashCommands = (local && ptyFirst) || (!local && canConfigureTab);
  const availableAppCommands = useMemo<readonly AppSlashCommandName[] | undefined>(() => {
    if (!canAppSlashCommands) return undefined;
    const list: AppSlashCommandName[] = ["clear", "restart", "plan", "compact"];
    if (tab.harness === "claude" && backend.setFastMode) list.push("fast");
    if (local) list.push("add-dir");
    return list;
  }, [canAppSlashCommands, tab.harness, backend.setFastMode, local]);

  const favEnabled = focused && active && (local || canConfigureTab) && !continuationOpen && !terminalMode;
  useFavouriteModelShortcuts(applyFavouriteByIndex, { enabled: favEnabled });

  // The hard stop has no keys unless the reader gives it some. A cloud tab's terminal view passes those through too.
  useShortcut("session.stop", () => (takesKey() ? (actions.pressedWith("shortcut"), stop("chat"), true) : false), {
    enabled: focused && active && !continuationOpen && !(remoteTerminal && terminalMode),
  });

  const answerPermission = useCallback(
    async (
      requestId: string,
      optionId: string,
      message?: string,
      secretHandleId?: string,
    ): Promise<PermissionAnswerOutcome | void> => {
      setPermissionNotice(null);
      try {
        const ask = pendingAsksRef.current.find((candidate) => candidate.requestId === requestId);
        const option = ask?.options?.find((o) => o.id === optionId);
        const id = option?.kind === "allow_once" ? "allow" : option?.kind === "deny" ? "deny" : optionId;
        const key = answerTab.prefix + requestId;
        const outcome = await giveAnswer(key, { id, label: option?.label ?? "Answered" },
          () => local
            ? respondPermissionOnce(backend.logSessionId, tab.id, requestId,
              () => backend.respondPermission(tab.id, requestId, optionId, message, secretHandleId))
            : backend.respondPermission(tab.id, requestId, optionId, message, secretHandleId).then(() => "sent" as const),
          answerTab.queuedPermissions && answeredTo(key, ask?.seq)?.state === "sent",
          ask?.seq);
        if (outcome === "already_answered") {
          setPermissionNotice("This request was already answered or is no longer open.");
        } else if (secretHandleId && local && outcome !== "sending") {
          noteSecretApproved(secretHandleId, backend.logSessionId, tab.id);
        }
        return outcome;
      } catch (e) {
        setError(local ? actionFailure(e, "Couldn’t send your permission response. Try again.") : commandError(e));
        if (secretHandleId) {
          throw e;
        }
      }
    },
    [backend, local, tab.id, answerTab],
  );

  const answerQuestions = useCallback(
    async (requestId: string, answers: Record<string, string>) => {
      setAnswering(true);
      try {
        // Never keep typed answers (which can include secrets) in the window's answer history.
        const ask = pendingAsksRef.current.find((candidate) => candidate.requestId === requestId);
        const question = ask?.questions?.[0];
        const index = question?.options.findIndex((option) => option.label === answers[question.question]) ?? -1;
        await giveAnswer(requestKey(backend.key, tab.id, requestId), { id: index < 0 ? "reply" : String(index), label: "Answered" }, async () => {
          await backend.answerQuestions(tab.id, requestId, answers);
          return "sent";
        }, false, ask?.seq);
      } catch (e) {
        setError(local ? actionFailure(e, "Couldn’t send your answers. Try again.") : commandError(e));
        throw e;
      } finally {
        setAnswering(false);
      }
    },
    [backend, local, tab.id],
  );

  // A question the CLI drew in its own terminal (PRO-460): only the runtime's own refusals are said as they are.
  const answerTerminalPrompt = useCallback(
    async (promptId: string, choice: number | null) => {
      if (!backend.answerTerminalPrompt) return;
      setAnswering(true);
      try {
        await backend.answerTerminalPrompt(tab.id, promptId, choice);
      } catch (e) {
        setError(terminalPromptError(e));
      } finally {
        setAnswering(false);
      }
    },
    [backend, tab.id],
  );

  // The goal card's Pause and Resume are Codex's own `/goal pause` and `/goal resume`, sent now rather than held
  // behind the turn; Edit puts the goal in the composer to change (PRO-380).
  const sendGoalCommand = useCallback((command: string) => {
    if (blockedRef.current) return;
    setError(null);
    void backend.send(tab.id, command, []).then((out) => {
      for (const ev of out.events) applyEvent(ev);
    }, (e) => setError(local ? actionFailure(e, "Couldn’t update the goal. Try again.") : commandError(e)));
  }, [backend, local, tab.id]);
  const editGoal = useCallback((objective: string) => {
    const put = () => {
      setDraft(tab.id, `/goal ${objective}`);
      focusDraftEnd();
    };
    // A message half written in the composer is not lost to the goal: the reader says whether it goes.
    const current = getDraft(tab.id).trim();
    if (!current || goalCommand(current) !== null) return put();
    showError("Edit puts the goal in the composer, which holds a message you haven't sent", undefined, {
      title: "Replace your draft with the goal?",
      key: `goal-edit:${tab.id}`,
      tone: "warning",
      icon: "target",
      copy: false,
      actions: [{ label: "Replace the draft", primary: true, run: put }],
    });
  }, [tab.id]);
  const focusDraftEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const scope = document.querySelector(`[data-tab-composer="${CSS.escape(tab.id)}"]`);
      if (!scope) return;
      const textarea = scope.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
      if (textarea) {
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        return;
      }
      const rich = scope.querySelector<HTMLElement>('[data-composer="rich"]');
      if (rich) {
        rich.focus({ preventScroll: true });
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(rich);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    });
  }, [tab.id]);
  const editPromptGenRef = useRef(0);
  useEffect(() => () => {
    editPromptGenRef.current += 1;
  }, [tab.id]);
  const editPrompt = useCallback((promptText: string, promptFiles?: readonly EditablePromptFile[]) => {
    const put = () => {
      const gen = ++editPromptGenRef.current;
      setDraft(tab.id, promptText);
      notifyDraftInjected(tab.id);
      focusDraftEnd();
      setAttachments((list) => {
        for (const item of list) {
          if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
          if (item.mediaToken) void Promise.resolve().then(() => fs.closeMedia(item.mediaToken!)).catch(() => {});
        }
        return [];
      });
      if (!local) return;
      if (!promptFiles?.length) return;
      void (async () => {
        const restored: Attachment[] = [];
        for (const file of promptFiles) {
          if (editPromptGenRef.current !== gen) return;
          if (!file.path) continue;
          let text: string | null | undefined;
          let fullText: string | undefined;
          let note: string | undefined;
          if (hasTextPreview(file.name)) {
            const read = await fs.readText(file.path).catch(() => null);
            if (editPromptGenRef.current !== gen) return;
            if (read && !read.binary) {
              text = textSnippet(read.content.slice(0, TEXT_PREVIEW_BYTES));
              if (isPastedTextFileName(file.name)) {
                fullText = read.content;
                note = longPasteLabel(read.content.length, countLines(read.content));
              }
            }
          }
          restored.push({
            id: `restored-file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
            name: file.name,
            size: file.size,
            ...(text !== undefined ? { text } : {}),
            ...(fullText !== undefined ? { fullText } : {}),
            ...(note !== undefined ? { note } : {}),
            file: { name: file.name, path: file.path, ...(file.mediaType ? { mediaType: file.mediaType } : {}) },
          });
        }
        if (editPromptGenRef.current !== gen) return;
        if (restored.length) {
          setAttachments(() => restored);
        }
      })();
    };
    const current = getDraft(tab.id).trim();
    const hasCurrentAttachments = attachmentsRef.current.length > 0;
    if ((!current && !hasCurrentAttachments) || (current === promptText.trim() && !hasCurrentAttachments)) return put();
    showError("Edit & resend puts that prompt in the composer, which holds a message you haven't sent", undefined, {
      title: "Replace your current draft?",
      key: `prompt-edit:${tab.id}`,
      tone: "warning",
      copy: false,
      actions: [{ label: "Replace the draft", primary: true, run: put }],
    });
  }, [tab.id, focusDraftEnd, local, attachmentsRef, setAttachments]);
  const chatAgent = useMemo(() => ({ id: tab.harness, name: agentLabel }), [tab.harness, agentLabel]);
  // A switch waiting for the reader's next message holds the history that message will carry.
  const waitingHandoff = usePendingHandoff(tab.id);
  // A fork names the chat it came from, as a link that opens it.
  const openForkParent = useParentChat({ tabId: tab.forkedFromTabId ?? null });
  const steer = useCallback(async () => {
    const text = getDraft(tab.id).trim();
    if (!text || goalCommand(text) !== null) return;
    setError(null);
    clearComposerSendError(sendScope);
    clearTabViewError(tab.id);
    // Cleared before it goes: what is typed while it is on its way is the next message.
    setDraft(tab.id, "");
    try {
      await sendWithTrack("steer", text, []);
    } catch (e) {
      returnToDraft(tab.id, text);
      setError(local ? actionFailure(e, "Couldn’t send the follow-up. Try again.") : commandError(e));
    }
  }, [local, sendScope, sendWithTrack, setError, tab.id]);
  const byHandNote = byHand
    ? `${agentLabel} was started by hand in this tab's terminal. ${handLock.model ? "Its model, effort and permission mode are" : "Its permission mode is"} changed there: TerminalX only restarts an agent it launched.`
    : null;
  // The conversation the chat is showing, when the app can start it again; and the one the tab holds, which its terminal offers.
  const reading = resumable(viewing ?? tab);
  const held = resumable(tab);
  const outbox = backend.outbox;
  // What became of the last model, effort or mode chosen here (a cloud tab).
  const settingsNotice = backend.settingsNotice?.(tab.id) ?? null;
  // A cloud tab's agent with no way to sign in in its workspace (PRO-78).
  const signIn = backend.signIn?.(tab.id) ?? null;
  // The same way out on a signed-out turn's card, where the reader is looking.
  const cloudSignIn = useCloudSignInAction(signIn && !signIn.machine ? { harness: tab.harness, signIn: signIn.signIn } : null, signIn && !signIn.machine ? signIn.organizationId : null);
  // What Up and Down recall in the composer: this tab's own messages, plus a cloud tab's commands still on their way.
  const outboxEntries = outbox?.entries(tab.id) ?? NO_ENTRIES;
  const outboxFollowUps = remoteFollowUps;
  // Held messages are in the tray when the runtime takes changes to them (#1328), not drawn again in the chat.
  const heldInTray = !!backend.changeHeldQueue;
  const heldRow = useCallback((id: string) => {
    const actorId = remoteFollowUps.find((followUp) => followUp.clientCommandId === id)?.actorId;
    if (!actorId || !shared?.you || shared.you.listed === false) return undefined;
    const mine = actorId === shared.you.userId;
    if (mine) return undefined;
    const manager = shared.you.role === "manager";
    return { author: nameOf(actorId), locked: manager ? null : HELD_NOT_YOURS, editLocked: HELD_EDIT_NOT_YOURS };
  }, [remoteFollowUps, shared, nameOf]);
  const history = useMemo(
    () => sentMessages(transcript, outbox && { entries: outboxEntries, followUps: outboxFollowUps }),
    [transcript, outbox, outboxEntries, outboxFollowUps],
  );
  // #1291: a cloud tab's messages on their way, drawn at the transcript's end as Queued cards until the conversation has them.
  const cloudPendingEvents = outboxEntries.length > 0 || outboxFollowUps.length > 0 ? view.events() : view.tailEvents();
  const pendingMessages = usePendingCloudMessages(`${backend.key}:${tab.id}`, outboxEntries, outboxFollowUps, cloudPendingEvents, tab.historyRead !== false);
  const chatPending = useMemo(() => (heldInTray ? pendingMessages.filter((message) => message.phase !== "held") : pendingMessages), [heldInTray, pendingMessages]);
  const resendCommand = useCallback((entry: OutboxEntry) => {
    if (!outbox) return;
    setError(null);
    void outbox.sendAgain(entry).catch((e) => setError(commandError(e)));
  }, [outbox]);
  const removeCommand = useCallback((entry: OutboxEntry) => {
    if (!outbox) return;
    setError(null);
    void outbox.remove(entry).catch((e) => setError(commandError(e)));
  }, [outbox]);
  const dismissCommand = useCallback((entry: OutboxEntry) => {
    if (!outbox?.dismiss) return;
    setError(null);
    void outbox.dismiss(entry).catch((e) => setError(commandError(e)));
  }, [outbox]);
  const deciding = transcript.pendingAsks.some(ask => log.permissionResponses?.get(ask.requestId) === "sending" || outbox?.deciding(ask.requestId));
  const expiredDecisionIds = useMemo(() => {
    if (!outbox?.expiredDecision || transcript.pendingAsks.length === 0) return undefined;
    let expired: Set<string> | undefined;
    for (const ask of transcript.pendingAsks) {
      if (outbox.expiredDecision(ask.requestId)) {
        expired ??= new Set();
        expired.add(ask.requestId);
      }
    }
    return expired;
  }, [outbox, outboxEntries, deciding, transcript.pendingAsks]);

  // Signed out of the agent itself (PRO-610): launch native headless browser /
  // device-code OAuth with inline copyable URL + live status instead of
  // kicking the user to Terminal `/login` or opening a `codex login` shell tab.
  const signInAgent = !local || recovery !== "signed_out" || !supportsHeadlessSignIn(tab.harness)
    ? undefined
    : async (incident: typeof loginIncident) => {
        const started = await agentAccounts.signInAgain(tab.harness, tabAccountId(tab));
        if (!loginCurrent(incident)) {
          await agentAccounts.addCancel(started.attemptId).catch(() => {});
          throw new Error("Sign-in cancelled");
        }
        incident.attemptId = started.attemptId;
        incident.started = started;
        setInlineSignIn({ incident, phase: "waiting", started, error: null });
        const controller = new AbortController();
        incident.pollController = controller;
        void waitForSignIn(started.attemptId, { signal: controller.signal })
          .then((finished) => {
            if (controller.signal.aborted || currentLogin.current !== incident || incident.cancelled) return;
            incident.attemptId = null;
            incident.pollController = null;
            if (finished.status === "signedInAgain" || finished.status === "added") {
              setInlineSignIn({ incident, phase: "signed_in", started, error: null });
              announceReadiness(tab.harness, { state: "ready", checkedAt: new Date().toISOString(), version: null });
            } else if (finished.status === "expired") {
              incident.launched = false;
              setLoginPending((cur) => (cur === incident ? null : cur));
              setInlineSignIn({ incident, phase: "expired", started, error: `${agentLabel} sign-in expired. Click Sign in to start again.` });
            } else if (finished.status === "failed") {
              incident.launched = false;
              setLoginPending((cur) => (cur === incident ? null : cur));
              setInlineSignIn({ incident, phase: "failed", started, error: finished.message });
            } else if (finished.status === "cancelled") {
              incident.launched = false;
              setLoginPending((cur) => (cur === incident ? null : cur));
              setInlineSignIn((cur) => (cur?.incident === incident ? null : cur));
            }
          })
          .catch(() => {
            // Polling error while readiness observer is still active: keep pending
            // so external readiness or explicit Retry can still verify sign-in.
          });
      };

  const signInOpening = inlineSignIn?.incident === loginIncident && !loginIncident.cancelled && inlineSignIn.phase === "starting";
  const signInBlockedReason = signInAgent
    ? localSignInBlockedReason({
        readOnly,
        worktreeRemoved: session.worktreeRemoved,
        canWrite: backend.caps.write,
        readOnlyReason: backend.readOnlyReason,
        gateBlocked: gate?.blocked ?? null,
        pendingAsks: transcript.pendingAsks.length,
        continueOpen,
        continuationOpen,
        recovering,
        signInOpening,
      })
    : null;
  const loginAllowed = useRef(false);
  loginAllowed.current = local && !readOnly && !session.worktreeRemoved && backend.caps.write && !backend.readOnlyReason && !gate?.blocked && !transcript.pendingAsks.length && !continueOpen && !continuationOpen;
  const loginCurrent = (incident: typeof loginIncident) => currentLogin.current === incident && !incident.cancelled && !incident.paused && loginAllowed.current;
  const refreshLogin = useSignInReadiness(loginPending === loginIncident && loginCurrent(loginIncident) && !recovering ? tab.harness : null, () => {
    const incident = loginIncident;
    if (!loginCurrent(incident) || incident.opening || incident.consumed || recovery !== "signed_out" || recoveryLock.current) return;
    abortIncidentAttempt(incident);
    setLoginPending(null);
    void recover("retry", "banner", async () => {
      await backend.stop(tab.id);
      if (!loginCurrent(incident)) return null;
      incident.consumed = true;
      return backend.send(tab.id, RECOVERY_PROMPT, []);
    });
  });

  async function requestSignIn() {
    if (!signInAgent || !loginAllowed.current || recoveryLock.current) return;
    let incident = currentLogin.current;
    if (incident.cancelled) {
      // Stop revokes the old automatic attempt permanently. An explicit
      // Sign in starts a new incident; late work from the old one stays revoked.
      incident = newLoginIncident();
      currentLogin.current = incident;
      setReplacementLogin({ initial: initialLogin, incident });
    }
    if (!loginCurrent(incident) || incident.opening) return;
    if (incident.launched) {
      // An explicit retry may recover a failed delivery; readiness events
      // alone never re-arm a consumed automatic attempt.
      incident.consumed = false;
      if (loginPending === incident) await refreshLogin();
      else setLoginPending(incident);
      return;
    }
    if (incident.started) {
      // A previous headless sign-in ended (expired, failed, or cancelled).
      // Verify credentials before starting another OAuth flow.
      incident.opening = true;
      const readiness = await checkAgentReadiness(tab.harness);
      incident.opening = false;
      if (!loginCurrent(incident) || recoveryLock.current) return;
      if (readiness.state !== "signed_out") {
        incident.launched = true;
        incident.consumed = false;
        if (loginPending === incident) await refreshLogin();
        else setLoginPending(incident);
        return;
      }
      incident.started = null;
    }
    incident.launched = true;
    incident.opening = true;
    setInlineSignIn({ incident, phase: "starting", started: null, error: null });
    const done = actions.start("sign_in");
    try {
      await signInAgent(incident);
      if (currentLogin.current === incident && !incident.cancelled) setLoginPending(incident);
      done("ok");
    } catch (e) {
      incident.launched = false;
      setInlineSignIn((cur) => (cur?.incident === incident ? null : cur));
      if (loginCurrent(incident)) setError(actionFailure(e, "Couldn’t start sign-in. Try again."));
      done("failed", failure(e));
    } finally { incident.opening = false; }
  }

  // Pending requests and recovery sit with the composer in the chat, where the
  // reply goes; over a terminal there is no composer, so they head the pane.
  // A request on its own is part of the turn: the chat draws it inline, at the
  // messages' width, after what the agent said (PRO-382).
  // Only while the tab waits on it, as the banner did: once the turn moves on, an answer on its way is no request.
  const asksInChat = !recovery && tab.status === "waiting" && transcript.pendingAsks.length > 0;
  const namedProject = remoteProjectName(session, backend);
  // A quick chat (`isQuickChat`) has no project: its path is a scratch directory that names nothing.
  const projectName = session.kind === "quick" ? null : namedProject || basename(session.projectPath) || null;
  const askMeta = [tab.permissionMode ? modeLabel(tab.permissionMode) : null, projectName].filter(Boolean).join(" · ") || null;
  // A question the agent's CLI drew in its own terminal and is stopped on (PRO-460). A request or a recovery says
  // more; over the terminal the reader is looking at the question itself.
  const terminalPrompt = !recovery && tab.status === "waiting" && transcript.pendingAsks.length === 0 ? transcript.terminalPrompt : undefined;
  /** Stop the tab and open the continuation dialog. */
  const continueInNewSession = () => {
    if (recoveryLock.current) {
      actions.rejected("continue_new", "in_progress");
      return;
    }
    // A dialog is tentative: suspend automatic retry until dismissal,
    // and revoke it only when the handoff is actually delivered.
    if (recovery === "signed_out") {
      loginIncident.paused = true;
      continuationLogin.current = loginIncident;
    }
    recoveryLock.current = true;
    setRecovering(true);
    // Told once the dialog ends: delivered (with where to), cancelled, or the stop before it failed.
    const done = actions.start("continue_new");
    const shownFor = recovery;
    void backend.stop(tab.id).then(() => {
      continueDone.current = done;
      setContinueFor(shownFor);
      setContinueOpen(true);
    }).catch(e => {
      setError(actionFailure(e, "Couldn’t prepare continuation in a new session. Try again."));
      restoreContinuationLogin();
      done("failed", failure(e));
    }).finally(() => {
      recoveryLock.current = false;
      setRecovering(false);
    });
  };

  const orgLimitOwner = useOrgLoginOwner(orgUsageLimit ? cloudOrg : null, tab.harness);
  // On a runtime the other agent's tab is opened there (#1327), when the runtime has that agent.
  const handOffTab = (agent: string) => handoff && runtimeAgents?.some((candidate) => candidate.id === agent)
    ? () => setRemoteHandoff({ agent, purpose: { kind: "continue" }, actions: handoff }) : undefined;
  const switchTo = handOffTab(switchTarget(tab.harness));
  const orgLimit: OrgLimit | null = orgUsageLimit && cloudOrg ? {
    harness: tab.harness,
    organization: accountStatus.organizations?.find((org) => org.id === cloudOrg)?.name ?? "the organization",
    who: orgLimitOwner,
    onSwitch: backend.caps.write && switchTo ? () => switchTo() : undefined,
  } : null;
  // Continue in new session: this computer's dialog for a local tab, the runtime's handoff for a cloud one.
  const continueElsewhere = local ? continueInNewSession : handOffTab(tab.harness);
  const continueElsewhereRef = useRef(continueElsewhere);
  continueElsewhereRef.current = continueElsewhere;
  const handleContinueElsewhere = useCallback(() => {
    continueElsewhereRef.current?.();
  }, []);
  const failureInChat = useMemo(() => {
    if (!lastTurn || !recovery) return;
    const message = RECOVERY_MESSAGES[recovery];
    if (lastTurn.work.some(item => item.kind === "error" && item.text === message)) return message;
    if (lastTurn.completed?.status === "error") return lastTurn.finalText;
  }, [lastTurn, recovery]);
  const activeInlineSignIn = inlineSignIn?.incident === loginIncident && !loginIncident.cancelled ? inlineSignIn : null;
  const inlineSignInView: InlineSignInState | null = activeInlineSignIn ? {
    phase: activeInlineSignIn.phase,
    agentName: agentLabel,
    started: activeInlineSignIn.started,
    error: activeInlineSignIn.error,
    onOpenPage: activeInlineSignIn.started?.attemptId
      ? () => agentAccounts.openPage(activeInlineSignIn.started!.attemptId)
      : undefined,
    onCancel: () => {
      abortIncidentAttempt(loginIncident);
      loginIncident.launched = false;
      setLoginPending(null);
      setInlineSignIn(null);
    },
  } : null;
  const localAutoResumeState = useSessionAutoResume(backend.logSessionId, tab.id, local, tab.goesOnAt ?? null);
  const recoveryRef = useRef(recovery);
  recoveryRef.current = recovery;
  const remoteAutoResumeCanFire = !local && !readOnly && backend.caps.write && !gate?.blocked;
  const remoteAutoResumeCanFireRef = useRef(remoteAutoResumeCanFire);
  remoteAutoResumeCanFireRef.current = remoteAutoResumeCanFire;
  const remoteAutoResumeState = useRemoteSessionAutoResume(backend.key, tab.id, !local, {
    onFire: async (prompt) => {
      await backend.send(tab.id, prompt, []);
    },
    // With another chat in front nothing is read into this one, so the list of chats is asked as well.
    canFire: () => recoveryRef.current === "usage_limit" && remoteAutoResumeCanFireRef.current && !cloudTabMovedOn(tab.id),
  });
  const { follow: followRemoteLimit, end: endRemoteLimit } = remoteAutoResumeState;
  const refusedTurn = lastTurn?.key;
  const refusedAt = lastTurn?.completed?.ts ?? lastTurn?.ts;
  const turnWentWell = !recovery && lastTurn?.completed?.status === "ok";
  const limitResetsAt = transcript.rateLimit?.resetsAt ?? null;
  const limitWindow = transcript.rateLimit?.window;
  useEffect(() => {
    if (local) return;
    if (turnWentWell) endRemoteLimit();
    else if (recovery === "usage_limit" && remoteAutoResumeCanFire && refusedTurn && refusedAt) {
      followRemoteLimit({ turn: refusedTurn, hitAtMs: Date.parse(refusedAt), resetsAtMs: limitResetsAt, window: limitWindow });
    }
  }, [local, recovery, turnWentWell, remoteAutoResumeCanFire, refusedTurn, refusedAt, limitResetsAt, limitWindow, followRemoteLimit, endRemoteLimit]);
  const autoResumeState = local ? localAutoResumeState : remoteAutoResumeState;
  // Security invariant (D5): NEVER auto-switch org-owned accounts on cloud workspaces.
  // Another account helps against a limit, not against a connection that was lost.
  const autoResumeSwitchTarget = local && !autoResumeState.entry?.cutOff && tab.providerSessionId ? accountSwitch.withRoom[0] ?? null : null;
  const autoResumeControl: AutoResumeControls | null = autoResumeState.entry
    ? {
        entry: autoResumeState.entry,
        busy: autoResumeState.busy || recovering || !!accountSwitch.switching,
        onCancel: () => autoResumeState.cancel(),
        onSnooze: (ms) => autoResumeState.snooze(ms),
        onSwitchAccount: autoResumeSwitchTarget
          ? () => void accountSwitch.switchTo(autoResumeSwitchTarget)
          : undefined,
        switchAccountLabel: autoResumeSwitchTarget
          ? `Switch to ${autoResumeSwitchTarget.label}`
          : undefined,
        queued: heldQueue.waitsForLimit?.until !== undefined && !heldQueue.paused ? heldQueue.items.length : 0,
      }
    : null;
  // A message written while the chat waits for its limit joins the queue, and goes out when the limit resets.
  const limitWaits = local && !working && isAutoResumePending(localAutoResumeState.entry) && !localAutoResumeState.entry?.cutOff;
  waitsForLimit.current = limitWaits;
  // The limit's card is above the queue then (`recoveryBanner`), and names the reset.
  const limitSaid = recovery === "usage_limit" && !orgLimit && transcript.rateLimit?.resetsAt != null;
  const remoteMachineId = !local ? parseMachineKey(backend.key)?.machineId : undefined;
  const cloudWorkspaceName = cloudParsed
    ? (findCloudWorkspace(getCloudCatalog(), cloudParsed.orgId, cloudParsed.workspaceId)?.workspace.name ?? session.title ?? "Cloud VM")
    : "Cloud VM";
  const canManageCloudWorkspace = Boolean(
    !local &&
    cloudParsed &&
    backend.caps.write &&
    !backend.readOnlyReason &&
    (!shared?.you || shared.you.listed === false || shared.you.role === "manager"),
  );
  const cloudWorkspace = cloudParsed ? findCloudWorkspace(getCloudCatalog(), cloudParsed.orgId, cloudParsed.workspaceId)?.workspace : undefined;
  const cloudAuthority = backend.modelClient?.connection.state === "connected"
    ? backend.modelClient.connection.authority
    : (cloudWorkspace?.authority ?? null);
  const canActOnPipeline = local
    ? Boolean(!readOnly && backend.caps.write && !backend.readOnlyReason)
    : Boolean(!readOnly && canManageCloudWorkspace && cloudAuthority === "manage");
  const cloudAntigravitySignIn =
    !local && cloudParsed && tab.harness === "antigravity"
      ? canManageCloudWorkspace
        ? {
            label: "Sign in & retry",
            harness: "antigravity",
            onSignInAndRetry: () => {
              openCloudAntigravitySignInDialog({
                orgId: cloudParsed.orgId,
                workspaceId: cloudParsed.workspaceId,
                name: cloudWorkspaceName,
                onSignedIn: () => {
                  antigravityStatus.refresh();
                  void backend.stop(tab.id).catch(() => undefined).finally(() => {
                    const failedSeq = lastTurn?.prompt?.seq;
                    if (failedSeq != null && backend.resendMessage) void sendAgain(failedSeq);
                    else void retry(undefined, "chat");
                  });
                },
              });
            },
          }
        : {
            harness: "antigravity",
            note: "Ask an admin to sign in to Antigravity",
          }
      : undefined;
  // The turn was cut off here, and the session goes on with it by itself, or no longer does.
  const cutOffTurn = local && !readOnly && tab.status !== "in_progress" && !transcript.pendingAsks.length && backend.caps.write
    && !!autoResumeControl && timerCard(autoResumeControl.entry, recovery) === "notice"
    && (!lastTurn || Date.parse(lastTurn.ts) <= autoResumeControl.entry.armedAtMs); // Not one that somebody began since.
  // No timer says so, as where the chat never had one: the runtime noted with the tab that the warning of a lost connection
  // is a restart's. Then the chat says what Home says of it.
  const cutOffByARestart = local && !readOnly && !transcript.pendingAsks.length && backend.caps.write
    && recovery === "disconnected" && tab.status === "waiting" && tab.cutOffByRestart === true;
  // A message nobody wrote is about to be sent: that comes before anything else this place could say.
  const aboutToGoOn = cutOffTurn && (isAutoResumePending(autoResumeControl.entry) || autoResumeControl.entry.status === "dispatching");
  // On another computer the timer is out of reach: only that it runs is known. The time may be one left from before the
  // chat went on, so a turn begun since, or one that ended well, says nothing of it.
  const soonThere = useGoesOnSoon(local ? null : tab.goesOnAt) && !local && !readOnly && tab.status !== "in_progress" && !recovery && !transcript.pendingAsks.length
    && (!lastTurn || (Date.parse(lastTurn.ts) < tab.goesOnAt! && lastTurn.completed?.status !== "ok"));
  const failureSignIn = signInAgent
    ? {
        label: "Sign in & retry",
        onSignIn: () => void requestSignIn(),
        inlineSignIn: inlineSignInView,
        pending: loginPending === loginIncident && !loginIncident.cancelled,
        disabledReason: signInBlockedReason ?? undefined,
      }
    : remoteMachineId
      ? {
          label: "Sign in & retry",
          remote: true,
          harness: tab.harness,
          machineId: remoteMachineId,
          disabledReason: !backend.caps.write ? (backend.readOnlyReason ?? "Read-only session") : undefined,
        }
      : (cloudAntigravitySignIn ?? cloudSignIn);
  const handoffOriginMeta = useMemo(() => {
    const prompt = handoffTurnPrompt ?? waitingHandoff;
    return prompt ? parseContinuationPrompt(prompt) : null;
  }, [handoffTurnPrompt, waitingHandoff]);
  const backToOriginalAgent = useMemo(() => {
    if (!handoffOriginMeta?.originalProvider) return undefined;
    const origProvider = handoffOriginMeta.originalProvider.trim().toLowerCase();
    const origTab =
      (handoffOriginMeta.tabId ? session.tabs.find((c) => c.id === handoffOriginMeta.tabId && c.id !== tab.id) : undefined) ??
      session.tabs.find((c) => c.id !== tab.id && c.harness.trim().toLowerCase() === origProvider);
    if (!origTab) return undefined;
    return {
      label: providerDisplayName(origProvider),
      onBack: () => selectSessionTab(backend.key, { kind: "agent", id: origTab.id }),
    };
  }, [handoffOriginMeta, session.tabs, tab.id, backend.key]);
  const cutOffNotice = (placement: "top" | "composer") => (
    <div className={cn("mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-2 max-[900px]:px-4", placement === "top" && "pt-2")}>
      {soonThere ? <GoesOnSoonNotice busy={recovering || !backend.caps.write} onStop={() => stop("banner")} />
        : <CutOffTurnNotice busy={recovering} onContinue={() => void sendContinue()} automatic={cutOffTurn ? autoResumeControl : null} />}
    </div>
  );
  const recoveryBanner = (placement: "top" | "composer") => aboutToGoOn || soonThere ? cutOffNotice(placement) : terminalPrompt ? (placement === "top" ? null :
    <div className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-2">
      <TerminalPromptCard prompt={terminalPrompt} agent={cloudAgentLabel(tab.harness)}
        busy={recovering || answering || !backend.caps.write} blockedReason={backend.approveBlockedReason ?? null}
        onAnswer={backend.answerTerminalPrompt ? (choice) => void answerTerminalPrompt(terminalPrompt.id, choice) : undefined}
        onOpenTerminal={ptyFirst ? () => void enterTerminalView(session, tab) : undefined}
        aside={<Button size="sm" variant="ghost" className="text-muted-foreground" disabled={recovering || !backend.caps.write} onClick={() => stop("banner")}>Stop session</Button>} />
    </div>
  ) : cutOffTurn || cutOffByARestart || (placement === "composer" && mayContinueCutOff) ? cutOffNotice(placement) : (placement === "composer" && (asksInChat || failureCardHandlesRecovery) ? null :
    <RecoveryBanner placement={placement} transcriptFailure={placement === "composer" ? failureInChat : undefined} kind={recovery} limit={transcript.rateLimit ?? null} waiting={waitingShown} native={tab.transport === "experimentalCodexStdio" || tab.transport === "structuredStdio"} asks={transcript.pendingAsks} busy={recovering || !backend.caps.write} answering={answering || deciding} answerBlockedReason={backend.approveBlockedReason ?? null}
        models={models.filter(m => m.id !== tab.model && !m.upgrade)} onOpenModels={refreshPickerModels} onPermission={answerPermission} onQuestions={answerQuestions}
        onPressed={actions.pressedWith}
        accounts={tab.providerSessionId ? { choices: recovery === "signed_out" ? accountSwitch.targets : accountSwitch.withRoom, switching: accountSwitch.switching, error: accountSwitch.error, onSwitch: (account) => void accountSwitch.switchTo(account) } : null}
        onRetry={(model) => void retry(model)} onStop={() => stop("banner")} onSendContinue={() => void sendContinue()} onResend={backend.resendUnsent && !gate?.blocked ? () => void resend() : undefined}
        onCompact={!readOnly && backend.caps.write && !gate?.blocked ? handleCompact : undefined}
        onOpenTerminal={placement === "composer" && ptyFirst ? () => void enterTerminalView(session, tab) : undefined}
        signInPending={loginPending === loginIncident && !loginIncident.cancelled}
        signInDisabledReason={signInBlockedReason}
        inlineSignIn={inlineSignInView}
        onSignIn={signInAgent ? () => void requestSignIn() : undefined}
        autoResume={autoResumeControl}
        onContinue={continueElsewhere} orgLimit={orgLimit} />
  );
  // Above the composer, what stopped the turn comes first and a late question under it: the question can wait, and must
  // not take the place of Sign in, Stop or "Don't continue". Where the window is low the question gives way, and scrolls.
  // Each has its own place, so neither starts anew when the other comes or goes: a sign-in goes on, a choice stays.
  const composerBanners = (
    <>
      {recoveryBanner("composer")}
      {lateQuestion && !terminalPrompt && (
        <div data-testid="late-question" className="mx-auto max-h-[60vh] min-h-24 w-full max-w-[var(--conversation-max-width,780px)] shrink overflow-y-auto bg-chat px-6 pb-2 max-[900px]:px-4">
          <AnswerTab value={null}><QuestionCard key={lateQuestion.requestId} ask={lateQuestion} busy={recovering} takesKeys={false}
            expiredNote="The agent went on without an answer. You can still give one: it is sent as a message."
            onAnswer={async (answers) => {
              if (Object.keys(answers).length) await send(lateAnswer(answers), []);
              const key = lateQuestionKey(tab.id, lateQuestion.requestId);
              putLateQuestionAway(key);
              setPutAway(key);
            }} /></AnswerTab>
        </div>
      )}
    </>
  );

  // Memoize derived transcript and TurnBlock/Chat callbacks so memo(TurnBlock) hits on streaming frames.
  const firstTurnStartedAt = log.firstTurnStartedAt;
  const chatTranscript = useMemo(() => {
    const needsAskStrip = !asksInChat && transcript.pendingAsks.length > 0;
    const continuousWorkingSince =
      firstTurnStartedAt != null &&
      transcript.turns.length === 1 &&
      transcript.workingSince != null &&
      firstTurnStartedAt < transcript.workingSince
        ? firstTurnStartedAt
        : undefined;
    if (!needsAskStrip && continuousWorkingSince == null) return transcript;
    return {
      ...transcript,
      ...(needsAskStrip ? { pendingAsks: NO_ASKS } : {}),
      ...(continuousWorkingSince != null ? { workingSince: continuousWorkingSince } : {}),
    };
  }, [asksInChat, firstTurnStartedAt, transcript]);
  const restorePromptToComposer = useCallback(async (prompt: { text: string; images?: ImageRef[]; files?: FileRef[] }) => {
    if (getDraft(tab.id).trim() || attachmentsRef.current.length > 0) return;
    if (prompt.text) {
      setDraft(tab.id, prompt.text);
      notifyDraftInjected(tab.id);
      focusDraftEnd();
    }
    // Remote VM attachment paths do not exist on this desktop disk; never invoke local file reads on them.
    if (!local) return;
    const restored: Attachment[] = [];
    if (prompt.images?.length) {
      for (const image of prompt.images) {
        try {
          const read = await filesApi.readImage(image.url);
          if (!read) continue;
          restored.push({
            id: `restored-img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
            name: image.name ?? read.name,
            image: { mediaType: read.mediaType, data: read.data, name: image.name ?? read.name },
            previewUrl: `data:${read.mediaType};base64,${read.data}`,
          });
        } catch {
          // Skip missing image files gracefully.
        }
      }
    }
    if (prompt.files?.length) {
      for (const file of prompt.files) {
        if (!file.path) continue;
        restored.push({
          id: `restored-file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
          name: file.name,
          size: file.size,
          file: { name: file.name, path: file.path, ...(file.mediaType ? { mediaType: file.mediaType } : {}) },
        });
      }
    }
    if (restored.length) {
      setAttachments((list) => (list.length === 0 ? restored : list));
    }
  }, [local, tab.id, attachmentsRef, setAttachments, focusDraftEnd]);
  const turnsRef = useRef(transcript.turns);
  turnsRef.current = transcript.turns;
  /**
   * What an edited message takes along, read before the chat is rewound: what cannot be sent again
   * refuses the edit while the message is still there.
   */
  const readEditedAttachments = useCallback(async (request: EditMessageRequest): Promise<EditedAttachments> => {
    if (blockedRef.current) throw new Error(blockedRef.current);
    if (!local) {
      // As it was sent: the request leaves out what cannot be drawn on this computer.
      const sent = turnsRef.current.find((turn) => turn.prompt?.seq === request.seq)?.prompt;
      if (sent?.images?.length || sent?.files?.length) throw new Error(RESEND_ATTACHMENTS);
      return { images: [], files: [] };
    }
    const lost = (name?: string) => new Error(`Couldn’t read ${name ? `“${name}”` : "an attachment"}, so the message was not changed. Attach the file again in the message box and send your text from there.`);
    const images: ImageInput[] = [];
    for (const image of request.images ?? []) {
      const read = await filesApi.readImage(image.url).catch(() => null);
      if (!read) throw lost(image.name);
      images.push({ mediaType: read.mediaType, data: read.data, name: image.name ?? read.name });
    }
    const files = (request.files ?? []).map((file) => {
      if (!file.path) throw lost(file.name);
      return { name: file.name, path: file.path, ...(file.mediaType ? { mediaType: file.mediaType } : {}) };
    });
    return { images, files };
  }, [local]);
  const sendEditedMessage = useCallback(async (request: EditMessageRequest, { images, files }: EditedAttachments, originalPromptText?: string) => {
    if (blockedRef.current) throw new Error(blockedRef.current);
    setError(null);
    setBusyRefused(null);
    setStopped(false);
    if (!local) {
      const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
      const out = await backend.send(tab.id, request.text, []);
      settle(out);
      return;
    }
    // Editing the first message after a switch rewinds to before it: the history it carried goes again.
    // Prefer the pre-reset prompt snapshot from handleEditMessage because resetting reloads the tab log
    // and removes the edited turn from turnsRef.current before sendEditedMessage runs.
    const original = originalPromptText ?? turnsRef.current.find((turn) => turn.prompt?.seq === request.seq)?.prompt?.text;
    const text = original && parseContinuationPrompt(original)?.message != null
      ? replaceUserMessage(original, request.text.trim() ? request.text : ATTACHMENT_ONLY_MESSAGE)
      : request.text;
    const pressedAt = Date.now();
    const settle = trackSend(backend.logSessionId, tab.id, backend.patchTab);
    const out = files.length
      ? await backend.send(tab.id, text, images, { pressedAt, files })
      : await backend.send(tab.id, text, images, { pressedAt });
    settle(out);
  }, [backend, local, tab.id, setError]);
  /** The chat went back but the edited message did not go out, and its editor is gone: it goes to the composer. */
  const returnEditedMessage = useCallback((request: EditMessageRequest, { images, files }: EditedAttachments, e: unknown) => {
    setError(local ? actionFailure(e, "Couldn’t send the edited message. It is in the message box; send it again from there.") : commandError(e));
    if (request.text) {
      returnToDraft(tab.id, request.text);
      notifyDraftInjected(tab.id);
    }
    const id = () => `returned-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const returned: Attachment[] = [
      ...images.map((image) => ({ id: id(), name: image.name ?? "image", image, previewUrl: `data:${image.mediaType};base64,${image.data}` })),
      ...files.map((file) => ({ id: id(), name: file.name, file })),
    ];
    if (returned.length) carryAttachments(tab.id, returned);
  }, [local, tab.id, setError, commandError]);
  const handleEditMessage = useCallback(async (request: EditMessageRequest): Promise<boolean> => {
    if (!turnActions?.reset) return false;
    // Snapshot the original prompt before resetting rewinds the tab log and clears turnsRef.current.
    const originalPromptText = turnsRef.current.find((turn) => turn.prompt?.seq === request.seq)?.prompt?.text;
    const attached = await readEditedAttachments(request);
    let preview: ResetChatPreview | null = null;
    let previewFailed = false;
    if (turnActions.previewReset) {
      try {
        preview = await turnActions.previewReset(tab.id, request.seq, "beforeTurn");
      } catch {
        previewFailed = true;
      }
    }
    // Never rewind without asking when what it does to files is unknown (the check failed) or
    // when changed files can't be put back: the dialog says which, and the person decides.
    const needsConfirm = previewFailed || (
      preview !== null &&
      (preview.files.length > 0 || preview.overlap.length > 0 || preview.isRunning));
    if (needsConfirm) {
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        setResetTarget({
          endSeq: request.seq,
          boundary: "beforeTurn",
          mode: "edit",
          // A failed check is tried again by the dialog, which says so if it fails again.
          initialPreview: previewFailed ? undefined : preview,
          onConfirmed: async () => {
            try {
              await sendEditedMessage(request, attached, originalPromptText);
            } catch (e) {
              returnEditedMessage(request, attached, e);
            }
            finish(true);
          },
          onCancelled: () => finish(false),
        });
      });
    }
    const warning = await turnActions.reset(tab.id, request.seq, false, null, "beforeTurn");
    if (warning) setError(warning);
    try {
      await sendEditedMessage(request, attached, originalPromptText);
    } catch (e) {
      returnEditedMessage(request, attached, e);
    }
    return true;
  }, [turnActions, tab.id, readEditedAttachments, sendEditedMessage, returnEditedMessage, setError]);
  const handleReset = useCallback((endSeq: number, target: ResetTarget) => {
    const boundary = target.boundary ?? "afterTurn";
    setResetTarget({
      endSeq,
      boundary,
      mode: "undo",
      target,
      onConfirmed: boundary === "beforeTurn" && target.prompt
        ? () => void restorePromptToComposer(target.prompt!)
        : undefined,
    });
  }, [restorePromptToComposer]);
  const handleLocalRetryInNewChat = useCallback((turn: Transcript["turns"][number]) => {
    if (turn.prompt) openAgentHandoff(session, tab, tab.harness, turn.prompt.text, true, { images: turn.prompt.images, files: turn.prompt.files });
  }, [session, tab]);
  const handleRemoteRetryInNewChat = useCallback((turn: Transcript["turns"][number]) => {
    if (!turn.prompt || !handoff) return;
    if (turn.prompt.images?.length || turn.prompt.files?.length) showError("Couldn't retry in a new chat", RESEND_ATTACHMENTS);
    else setRemoteHandoff({ agent: tab.harness, purpose: { kind: "retry", prompt: turn.prompt.text }, actions: handoff });
  }, [tab.harness, handoff]);
  const onRetryInNewChat = local && mayHandOff ? handleLocalRetryInNewChat : handoff ? handleRemoteRetryInNewChat : undefined;
  const handleLocalSecondOpinion = useCallback((turn: Transcript["turns"][number]) => {
    if (counterpart) openAgentHandoff(session, tab, counterpart.id, withActionPrompt(secondOpinionPrompt(turn), "review", session.id));
  }, [session, tab, counterpart]);
  const handleRemoteSecondOpinion = useCallback((turn: Transcript["turns"][number]) => {
    if (remoteCounterpart && handoff) setRemoteHandoff({ agent: remoteCounterpart.id, purpose: { kind: "review", prompt: withActionPrompt(secondOpinionPrompt(turn), "review", session.id) }, actions: handoff });
  }, [remoteCounterpart, handoff, session.id]);
  const onSecondOpinion = counterpart ? handleLocalSecondOpinion : remoteCounterpart && handoff ? handleRemoteSecondOpinion : undefined;
  const handleHandOffPlan = useCallback((plan: string) => {
    openAgentHandoff(session, tab, tab.harness, plan, true);
  }, [session, tab]);
  const handleSavePlan = useCallback(async (filename: string, content: string): Promise<string | null> => {
    if (backend.storeFiles) {
      const bytes = new TextEncoder().encode(content);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const data = btoa(binary);
      const stored = await backend.storeFiles([{ name: filename, data, mediaType: "text/markdown" }]);
      return stored[0]?.name ?? filename;
    }
    const client = !local && backend.modelClient && backend.modelClient.connection.state === "connected" ? backend.modelClient : null;
    if (client?.hasCapability("fs/1") && !backend.readOnlyReason) {
      const saved = await writeRemoteFile(client, filename, content, undefined);
      return saved.path || filename;
    }
    return null;
  }, [backend, local]);
  const mayConfigureGate = gate?.mayConfigure;
  const handleRemoteHandOffPlan = useCallback((plan: string) => {
    if (handoff) setRemoteHandoff({ agent: tab.harness, purpose: { kind: "retry", prompt: plan }, actions: handoff });
  }, [tab.harness, handoff]);
  const handleRetryLoad = useCallback(() => {
    if (local) void retryLoadTab(backend.logSessionId, tab.id);
    else void backend.retryLoad?.(tab.id);
  }, [local, backend, tab.id]);
  const handleLeavePlanMode = useCallback(() => {
    if (mayConfigureGate === false) return;
    void backend.setPermissionMode(tab.id, "manual").catch((e) => setError(local ? actionFailure(e, "Couldn’t change the permission mode. Try again.") : commandError(e)));
  }, [backend, mayConfigureGate, local, tab.id, setError, commandError]);
  const handleFork = useCallback((endSeq: number, into: "tab" | "session") => {
    if (!turnActions) return;
    void turnActions.fork(tab.id, endSeq, into).then(
      (forked) => showForkSuccess(into, forked.turn, forked.note),
      showForkError,
    );
  }, [turnActions, tab.id]);
  const readOnlyNotice = backend.sendHeldReason && backend.readOnlyReason === backend.sendHeldReason ? null : backend.readOnlyReason;
  const dismissComposerNotice = useCallback(() => {
    setLocalError(null);
    setBusyRefused(null);
    dismissComposerSendNotice(sendScope);
    clearTabViewError(tab.id);
  }, [sendScope, tab.id]);
  // The box says in short what the note above it says.
  const movedPlaceholder = handoffLock === null
    ? null
    : handoffLock === "moving"
      ? "This chat is moving to another device"
      : handoffLock === "moved" ? "This chat was continued on another device" : "This chat may already run on another device";
  const composerDisabledReason = fencedForHandoff
    ? handoffLock === "moving"
      ? "This session is being handed off to another device."
      : `${handoffLock === "moved" ? "This chat was continued on another device. Go on there" : "This chat may already run on another device. Look there first"}, or unlock it here with Continue on another device in the + menu.`
    : (gate?.blocked ?? notice ?? readOnlyNotice);
  const onDismissComposerNotice = !fencedForHandoff && !gate?.blocked && notice ? dismissComposerNotice : undefined;
  // It says to stop the agent first. Its turn can be over while helpers or commands it started still run, and nothing
  // else here offers a Stop then: this one stands beside the words, and asks, since what it ends is not in sight.
  const stopFirst = local && !readOnly && !recovering && !fencedForHandoff && !gate?.blocked && (!gate || gate.mayStop) && !!notice && !!otherCodeNotice(notice);
  const askToStop = useCallback(async () => {
    const yes = await confirmInApp({
      title: "Stop this session?",
      body: "The agent stops, and so does anything it still has running. The conversation stays.",
      action: "Stop session",
      destructive: true,
    });
    if (yes) stop("composer_notice");
  }, [stop]);
  const handleStopFirst = useCallback(() => {
    void askToStop();
  }, [askToStop]);
  const handleComposerStop = useCallback(() => {
    if (interrupts && !unanswered) interrupt();
    else stop("chat");
  }, [interrupts, unanswered, interrupt, stop]);
  const handleSetModel = useCallback((m: string) => {
    if (mayConfigureGate === false || optimistic) return;
    rememberLocalLaunch(tab.harness, { model: m });
    if (recoveryRef.current) { void retryRef.current(m, "chat"); return; }
    // Not patched in here: the tab's model is what the agent is running, and the
    // session's own update says when that has changed or is still on its way (#404).
    void backend.setModel(tab.id, m).catch((e) => setError(local ? actionFailure(e, "Couldn’t change the model. Try again.") : commandError(e)));
  }, [mayConfigureGate, optimistic, rememberLocalLaunch, tab.harness, tab.id, backend, local, setError, commandError]);
  const handleSetEffort = useCallback((e: string | null) => {
    if (mayConfigureGate === false || optimistic) return;
    rememberLocalLaunch(tab.harness, { effort: e });
    void backend.setEffort(tab.id, e).catch((err) => setError(local ? actionFailure(err, "Couldn’t change the reasoning effort. Try again.") : commandError(err)));
  }, [mayConfigureGate, optimistic, rememberLocalLaunch, tab.harness, tab.id, backend, local, setError, commandError]);
  const handleSetMode = useCallback((m: string) => {
    if (mayConfigureGate === false || optimistic) return;
    // Not patched in here either: the tab's mode is the one the agent is in (#417).
    void backend.setPermissionMode(tab.id, m).catch((e) => setError(local ? actionFailure(e, "Couldn’t change the permission mode. Try again.") : commandError(e)));
  }, [mayConfigureGate, optimistic, tab.id, backend, local, setError, commandError]);
  const handleLocalCycleMode = useCallback(() => {
    if (mayConfigureGate === false || optimistic) return;
    void backend.cyclePermissionMode?.(tab.id).catch((e) => setError(actionFailure(e, "Couldn’t change the permission mode. Try again.")));
  }, [mayConfigureGate, optimistic, backend, tab.id, setError]);
  const handleRemoteCycleMode = useCallback(() => {
    if (mayConfigureGate === false || optimistic) return;
    const cycle = ["manual", "acceptEdits", "auto", "plan"] as const;
    const current = pickerMode(tab.permissionMode)?.id ?? tab.permissionMode;
    const idx = cycle.indexOf(current as (typeof cycle)[number]);
    const next = cycle[(idx + 1) % cycle.length];
    void backend.setPermissionMode(tab.id, next).catch((e) => setError(commandError(e)));
  }, [mayConfigureGate, optimistic, tab.permissionMode, tab.id, backend, setError, commandError]);
  const handleSetFastMode = useCallback((enabled: boolean) => {
    if (mayConfigureGate === false || optimistic) return;
    void backend.setFastMode?.(tab.id, enabled).catch((e) => setError(local ? actionFailure(e, "Couldn’t change Fast mode. Try again.") : commandError(e)));
  }, [mayConfigureGate, optimistic, backend, tab.id, local, setError, commandError]);
  const handleDismissFastModeNotice = useCallback(() => {
    void backend.dismissFastModeNotice?.(tab.id).catch((e) => setError(local ? actionFailure(e, "Couldn’t dismiss the Fast mode notice. Try again.") : commandError(e)));
  }, [backend, tab.id, local, setError, commandError]);
  const handleSwitchModel = useCallback((req: ModelSwitchRequest) => {
    void switchModel(req);
  }, [switchModel]);
  const handleLinkIssue = useCallback(() => {
    openLinkIssue(session.id);
  }, [session.id]);
  const handleContinueOnDevice = useCallback(() => {
    setDeviceHandoffOpen(true);
  }, []);
  const onDraftChange = useCallback((v: string) => {
    if (viewError) clearTabViewError(tab.id);
    setDraft(tab.id, v);
    if (collabLive && v) presenceTyping(shared!.key);
    // Not switched to another account while the person types here (#981).
    if (local && v) noteComposerTyping(session.id, tab.id);
  }, [viewError, tab.id, collabLive, shared, local, session.id]);
  const handoffs = useMemo(
    () => handoffsFor(transcript, isGit && changes.files.length > 0, deleteWorkspace, !local || (forge !== "localOnly" && !isGitlab(forge)), session.id),
    [transcript, isGit, changes.files.length, deleteWorkspace, local, forge, session.id],
  );
  const remoteClient = !local && backend.modelClient && backend.modelClient.connection.state === "connected" ? backend.modelClient : null;
  const remoteAiAssist = !!remoteClient?.hasCapability("ai-assist/1");
  const remoteMcpStatus = !!remoteClient?.hasCapability("mcp-status/1");
  // One function for as long as it asks the same tab: the control asks again whenever it gets another.
  const fetchRemoteMcpStatus = useCallback(
    (_cwd: string, harness: string, refresh?: boolean) => {
      if (!remoteClient) return Promise.reject(new Error("This workspace is disconnected. Reconnect and try again."));
      return remoteClient.mcpStatus({ sessionId: backend.logSessionId, tabId: tab.id, harness, refresh }) as unknown as Promise<import("@/lib/api").McpStatusSnapshot>;
    },
    [remoteClient, backend.logSessionId, tab.id],
  );
  const activeSideQuestionRef = useRef<string | null>(null);
  const cancelActiveSideQuestion = useCallback(() => {
    const id = activeSideQuestionRef.current;
    if (id) {
      activeSideQuestionRef.current = null;
      if (local) cancelSideQuestion(id);
      else if (remoteClient && remoteAiAssist) void cancelRemoteSideQuestion(remoteClient, id);
    }
    cancelSideQuestionThread(tab.id);
  }, [local, remoteClient, remoteAiAssist, tab.id]);
  useEffect(() => {
    if (!active) {
      cancelActiveSideQuestion();
    }
  }, [active, cancelActiveSideQuestion]);
  useEffect(() => {
    return () => {
      cancelActiveSideQuestion();
    };
  }, [session.id, tab.id, cancelActiveSideQuestion]);
  // Local tabs run side questions locally; cloud/machine tabs run strictly on the remote runtime via `ai-assist/1`
  // and NEVER route cloud chat text to the user's local personal CLIs (C7).
  const canAskSideQuestion = (local || remoteAiAssist) && (tab.harness === "claude" || tab.harness === "codex");
  const askSideQuestionResponder = useMemo(() => {
    if (!canAskSideQuestion) return undefined;
    const onActiveRequestChange = (requestId: string | null, settledRequestId?: string) => {
      if (requestId !== null) {
        activeSideQuestionRef.current = requestId;
      } else if (!settledRequestId || activeSideQuestionRef.current === settledRequestId) {
        activeSideQuestionRef.current = null;
      }
    };
    if (local) {
      return createSideQuestionResponder({
        sessionId: session.id,
        tabId: tab.id,
        cwd: session.cwd,
        harness: tab.harness,
        model: tab.model,
        onActiveRequestChange,
      });
    }
    if (remoteClient && remoteAiAssist) {
      return createRemoteSideQuestionResponder(remoteClient, {
        sessionId: backend.logSessionId,
        tabId: tab.id,
        model: tab.model,
        onActiveRequestChange,
      });
    }
    return undefined;
  }, [canAskSideQuestion, local, remoteClient, remoteAiAssist, backend.logSessionId, session.id, session.cwd, tab.id, tab.harness, tab.model]);

  const harnessCanSteer = harnesses.find((h) => h.id === tab.harness)?.caps?.steer ?? true;
  const composerCanSteer = !!(backend.caps.steer && harnessCanSteer && backend.caps.write && !gate?.blocked);
  const canSteer = !!(composerCanSteer && working && (!backend.changeHeldQueue || followUps === "hold"));
  const heldReplacedSeqs = useMemo(() => {
    const seqs = new Set<number>();
    for (const item of heldQueue.items) {
      if (item.replaces != null) seqs.add(item.replaces);
    }
    return seqs.size > 0 ? seqs : undefined;
  }, [heldQueue.items]);

  // What the worktree's branch changes, over the composer: a local chat on its own branch.

  const openMcpInTerminal = useCallback(async () => {
    if (!local || !ptyFirst) return;
    await enterTerminalView(session, tab);
    await pty.write(paneId, "/mcp");
    await new Promise((done) => setTimeout(done, 120));
    await pty.write(paneId, "\r");
  }, [local, ptyFirst, session, tab, paneId]);

  const deviceHandoffSource = useMemo<HandoffSource | null>(() => {
    if (readOnly || optimistic || !backend.caps.write || backend.readOnlyReason) return null;
    if (local) {
      if (session.worktreeRemoved) return null;
      const sourcePath = session.cwd || session.projectPath;
      if (!sourcePath) return null;
      return {
        kind: "local",
        path: sourcePath,
        projectName: basename(session.projectPath || sourcePath) || session.title || "project",
        title: session.title,
        branch: session.branch ?? null,
        sessionId: session.id,
        tabId: tab.id,
        currentAgent: tab.harness,
        currentModel: tab.model ?? null,
        currentEffort: tab.effort ?? null,
        permissionMode: tab.permissionMode ?? null,
        stopSourceTab: () => backend.stop(tab.id),
      };
    }
    const machineParsed = parseMachineKey(backend.key);
    if (machineParsed) {
      const store = getMachineConnections();
      const machine = store.machines.find((m) => m.machineId === machineParsed.machineId);
      const client = store.connections[machineParsed.machineId]?.client ?? backend.modelClient ?? null;
      if (!client) return null;
      return {
        kind: "machine",
        machineId: machineParsed.machineId,
        machineName: machine?.name ?? machineParsed.machineId,
        ...(machineParsed.projectId ? { projectId: machineParsed.projectId } : {}),
        projectName: namedProject || basename(session.projectPath || session.cwd) || session.title || "project",
        title: session.title,
        branch: session.branch ?? null,
        sessionId: backend.logSessionId,
        tabId: tab.id,
        currentAgent: tab.harness,
        currentModel: tab.model ?? null,
        currentEffort: tab.effort ?? null,
        permissionMode: tab.permissionMode ?? null,
        client,
        stopSourceTab: () => backend.stop(tab.id),
      };
    }
    const cloudParsed = parseCloudWorkspaceKey(backend.key);
    if (cloudParsed) {
      const wsKey = cloudWorkspaceKey(cloudParsed.orgId, cloudParsed.workspaceId);
      const client = connectedCloudClient(wsKey) ?? backend.modelClient ?? null;
      if (!client) return null;
      const wsItem = findCloudWorkspace(getCloudCatalog(), cloudParsed.orgId, cloudParsed.workspaceId);
      return {
        kind: "cloud",
        orgId: cloudParsed.orgId,
        workspaceId: cloudParsed.workspaceId,
        workspaceName: wsItem?.workspace.name ?? cloudParsed.workspaceId,
        projectName: namedProject || basename(session.projectPath || session.cwd) || session.title || "project",
        title: session.title,
        branch: session.branch ?? null,
        sessionId: backend.logSessionId,
        tabId: tab.id,
        currentAgent: tab.harness,
        currentModel: tab.model ?? null,
        currentEffort: tab.effort ?? null,
        permissionMode: tab.permissionMode ?? null,
        client,
        stopSourceTab: () => backend.stop(tab.id),
      };
    }
    return null;
  }, [
    namedProject,
    readOnly,
    optimistic,
    backend,
    local,
    session.worktreeRemoved,
    session.cwd,
    session.projectPath,
    session.title,
    session.branch,
    session.id,
    tab.id,
    tab.harness,
    tab.model,
    tab.effort,
    tab.permissionMode,
  ]);

  const handleLoadOlder = useCallback(() => {
    void loadOlderTabEvents(backend.logSessionId, tab.id);
  }, [backend.logSessionId, tab.id]);
  const handleEnsureAllLoaded = useCallback(() => {
    void loadAllOlderTabEvents(backend.logSessionId, tab.id);
  }, [backend.logSessionId, tab.id]);

  const progress = useSessionProgress({ transcript, session, tab, working, local, enabled: active && !readOnly && !optimistic, client: backend.modelClient });
  // The agent ended its turn with steps of its own still open. It never goes on after an end by itself: a person asks for it.
  const continueOpenSteps = offersContinue(progress, transcript) && !recovery && tab.status !== "in_progress" && tab.status !== "waiting"
    && backend.caps.write && !gate?.blocked && !mayContinueCutOff && !cutOffTurn && !heldQueue.items.length;

  const chat = (
    <RecoveryReports.Provider value={reporter}>
    <StreamingChat
      streamSessionId={backend.logSessionId}
      streamTabId={tab.id}
      sessionId={backend.logSessionId}
      linkSessionId={session.id}
      fileSourceKey={fileSourceKey}
      fileRoot={fileRoot}
      gitSourceKey={gitSource?.key}
      tabId={tab.id}
      checkpointTabId={(turnActions || backend.checkpoints) && !readOnly ? tab.id : undefined}
      checkpoints={turnActions?.checkpoints ?? backend.checkpoints}
      transcript={chatTranscript}
      stepsInLine={!!progress?.steps.length && !progress.scope}
      active={active}
      takesKeys={focused && active && !continuationOpen && !terminalMode}
      askDetail
      askMeta={askMeta}
      answerBlockedReason={backend.approveBlockedReason ?? null}
      expiredDecisionIds={expiredDecisionIds}
      cwd={local ? session.cwd : backend.checkoutPath ?? undefined}
      remote={!local}
      live={live}
      loading={stillLoading}
      // A local or cloud tab whose conversation could not be read says so, and can read it again.
      loadError={!readOnly ? (local ? (log.loadError ?? null) : (backend.historyError?.(tab.id) ?? null)) : null}
      onRetryLoad={!readOnly && (local || backend.retryLoad) ? handleRetryLoad : undefined}
      hasMoreOlder={local && !terminalTab && Boolean(log.hasMoreOlder)}
      loadingOlder={local && !terminalTab && Boolean(log.loadingOlder)}
      olderLoadError={local && !terminalTab ? (log.olderLoadError ?? null) : null}
      onLoadOlder={local && !terminalTab ? handleLoadOlder : undefined}
      onEnsureAllLoaded={local && !terminalTab ? handleEnsureAllLoaded : undefined}
      progressing={live && tab.status === "in_progress" && !recovery && !transcript.pendingAsks.length}
      answering={answering || deciding || recovering || !backend.caps.write}
      onAddToChat={readOnly ? undefined : addToChat}
      onAnswerPermission={answerPermission}
      onAnswerQuestions={answerQuestions}
      onCancelAsk={interrupts ? interrupt : undefined}
      onHandOffPlan={
        local && mayHandOff
          ? handleHandOffPlan
          : !local && handoff
            ? handleRemoteHandOffPlan
            : undefined
      }
      onSavePlan={backend.storeFiles || (!local && remoteClient?.hasCapability("fs/1") && !backend.readOnlyReason) ? handleSavePlan : undefined}
      onLeavePlanMode={handleLeavePlanMode}
      onSendQueuedNow={backend.sendQueuedNow && !gate?.blocked ? sendQueuedNow : undefined}
      sending={sending}
      onCancelSending={sending ? cancelPendingSend : undefined}
      turnLinkFor={turnLinkFor}
      pending={outbox && chatPending.length > 0 && (
        <CloudPendingMessages
          messages={chatPending}
          workspace={outbox.workspaceStatus}
          nameOf={nameOf}
          onSendAgain={!readOnly && !gate?.blocked ? resendCommand : undefined}
          onRemove={!readOnly ? removeCommand : undefined}
          onDismiss={!readOnly && outbox.dismiss ? dismissCommand : undefined}
          // Escape for the running turn; the runtime then sends what it holds.
          onSendNow={interrupts && working && !readOnly && !gate?.blocked ? interrupt : undefined}
        />
      )}
      firstMessage={local && !readOnly && log.firstMessage && <FirstMessage message={log.firstMessage} session={session} agent={agentLabel} setup={setup} />}
      onReset={canReset ? handleReset : undefined}
      onRetryInNewChat={onRetryInNewChat}
      onContinueInNewChat={!readOnly && !viewing && !gate?.blocked && (local ? mayHandOff : Boolean(handoff)) && continueElsewhere ? handleContinueElsewhere : undefined}
      signIn={failureSignIn}
      // Only a timer that no card above the composer shows.
      autoResume={autoResumeControl?.entry.cutOff || timerCard(autoResumeControl?.entry, recovery) ? null : autoResumeControl}
      backToOriginalAgent={backToOriginalAgent}
      onCompact={!readOnly && backend.caps.write && !gate?.blocked ? handleCompact : undefined}
      onSendAgain={backend.resendMessage && !gate?.blocked ? sendAgain : undefined}
      heldReplacedSeqs={heldReplacedSeqs}
      onRetry={backend.resendMessage && !gate?.blocked && !readOnly ? sendAgain : undefined}
      onSecondOpinion={onSecondOpinion}
      secondOpinionAgent={(counterpart ?? remoteCounterpart)?.name}
      onFork={canFork && turnActions ? handleFork : undefined}
      onSaveSnippet={setSnippetPrompt}
      // What a local tab offers and this one cannot, shown off with why (#1289).
      unavailable={chatUnavailable}
      turnSettings={turnSettings}
      agent={chatAgent}
      emptyState={emptyState}
      beforeTurns={
        <EarlierConversation
          // A handoff names the session by the id it has where it runs.
          sessionId={local ? session.id : backend.logSessionId}
          logSessionId={backend.logSessionId}
          tabs={session.tabs}
          currentTabId={tab.id}
          firstPrompt={handoffTurnPrompt ?? waitingHandoff ?? (local && log.hasMoreOlder ? undefined : transcript.turns[0]?.prompt?.text)}
          cwd={local ? session.cwd : backend.checkoutPath ?? undefined}
          remote={!local}
          fileSourceKey={fileSourceKey}
          fileRoot={fileRoot}
          gitSourceKey={gitSource?.key}
          read={readEarlierTab}
          waitingFor={waitingHandoff && !handoffTurnPrompt ? { agent: tab.harness, model: tab.model } : undefined}
        />
      }
      afterTurns={local && typeof session.bot?.id === "string" ? <BotChatCheckinFooter botId={session.bot.id} sessionId={session.id} /> : undefined}
      hideEmptyState={!!waitingHandoff && !transcript.turns.length}
      onGoalCommand={tab.harness === "codex" && !readOnly && backend.caps.write && !gate?.blocked ? sendGoalCommand : undefined}
      onEditGoal={tab.harness === "codex" && !readOnly && backend.caps.write && !gate?.blocked ? editGoal : undefined}
      onEditPrompt={!canReset && !readOnly && backend.caps.write && !gate?.blocked ? editPrompt : undefined}
      onEditMessage={canReset && !gate?.blocked ? handleEditMessage : undefined}
      footer={
        <>
        {local && localVmTasks ? <LocalVmTasksWithDraft key={JSON.stringify([session.id, tab.id, conversation])} session={session} tab={tab} conversation={conversation} active={active} readOnly={readOnly} /> : null}
        {!optimistic && session.kind !== "quick" && <SessionPipelineAttentionBanner sessionId={session.id} sessionKey={backend.key} sessionCwd={session.cwd} tabId={tab.id} working={working} canAct={canActOnPipeline} canSend={local && !readOnly && !fencedForHandoff && backend.caps.write && !gate?.blocked} />}
        {
        readOnly ? (
          // A conversation that is not running is read, and resumed from here: there is nobody to send to.
          <div className="mx-auto flex w-full max-w-[var(--conversation-max-width,780px)] flex-wrap items-center gap-x-3 gap-y-2 px-6 pb-4 pt-2 text-support text-muted-foreground max-[900px]:px-4" role="status" data-testid="conversation-read-only">
            <span className="min-w-0 flex-1">
              {viewing
                ? `An earlier conversation in this tab, with ${agentName(viewing.harness)}. It is kept as it was.`
                : `${agentLabel} is not running in this tab. Its conversation is kept here.`}
              {error ? <span className="mt-1 block text-warning">{error}</span> : null}
            </span>
            {viewing ? (
              <Button size="sm" variant="ghost" onClick={() => setViewing(null)}>
                Back to the current one
              </Button>
            ) : null}
            {reading && terminalTab ? (
              <Button size="sm" variant="outline" disabled={resuming} onClick={() => resume(reading)} data-testid="conversation-resume">
                <Play /> Resume here
              </Button>
            ) : null}
          </div>
        ) : (
        <>
        <AccountSwitchNote tabId={tab.id} reportedModel={transcript.model} modelName={(id) => modelLabel(tab.harness, id)} />
        {recovery !== "signed_out" && <AccountGoneNotice gone={accountSwitch.gone} targets={tab.providerSessionId ? accountSwitch.targets : []} switching={accountSwitch.switching} error={accountSwitch.error} onSwitch={(account) => void accountSwitch.switchTo(account)} />}
        <ProgressLine key={tab.id} progress={progress} tabId={tab.id} action={continueOpenSteps && (
          <Button size="xs" variant="outline" disabled={recovering} title={'Send "continue" to the agent in this conversation'} onClick={(e) => { actions.pressedWith(inputOf(e)); void sendContinue("chat"); }}>Continue</Button>
        )} />
        {composerBanners}
        {local && !readOnly && tab.harness === "codex" && (
          <div className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-2 empty:hidden max-[900px]:px-4">
            <CodexProjectNotice sessionId={session.id} tabId={tab.id} moved={tab.status} />
          </div>
        )}
        <UnsavedChatNotice sessionId={backend.logSessionId} tabId={tab.id} />
        <TabDraftComposer
          tabId={tab.id}
          canSteer={canSteer}
          onSteer={steer}
          heldTray={backend.changeHeldQueue ? <div className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] px-6 max-[900px]:px-4"><HeldQueueTray key={tab.id} scope={tab.id} queue={heldQueue} onChange={changeHeldQueue} disabled={!!gate?.blocked || optimistic} busy={working} limitSaid={limitSaid}
            onEditingChange={setEditingHeldIndex}
            onOpenTerminal={ptyFirst ? () => void enterTerminalView(session, tab) : undefined}
            unavailable={local ? undefined : { move: backend.unavailable?.moveHeld, pause: backend.unavailable?.pauseHeld }} row={local ? undefined : heldRow} /></div> : null}
          composerProps={{
            attachmentDraft,
            mcpStatus: local && !optimistic && session.cwd && (tab.harness === "claude" || tab.harness === "codex") ? (
              <McpStatusControl
                cwd={session.cwd}
                harness={tab.harness}
                onSignIn={ptyFirst ? openMcpInTerminal : undefined}
              />
            ) : !local && remoteClient && remoteMcpStatus && (tab.harness === "claude" || tab.harness === "codex") ? (
              <McpStatusControl
                cwd={backend.checkoutPath ?? backend.logSessionId}
                harness={tab.harness}
                fetchStatus={fetchRemoteMcpStatus}
              />
            ) : undefined,
            planOpen: transcript.pendingAsks.some((ask) => ask.kind === "permission" && ask.toolName === "ExitPlanMode"),
            editingHeldIndex,
            waking: outbox?.workspaceStatus === "resuming",
            onLinkIssue: (local && session.kind !== "quick") || (!local && (cloudParsed?.sessionId || parseMachineKey(session.id)?.sessionId) && remoteClient?.hasCapability("session/7") && !backend.readOnlyReason) ? handleLinkIssue : undefined,
            autoPr: local && !optimistic && !readOnly && session.kind !== "quick" ? (narrow, home) => <SessionAutoPrMenu session={session} project={autoPrProject} place={autoPrPlace} narrow={narrow} home={home} /> : undefined,
            beforeSend: local && session.bot?.home && typeof session.bot.id === "string" ? <AlsoSendsTo botId={session.bot.id} /> : undefined,
            aiEditor: local
              ? (tab.harness === "claude" ? localAiEditor(session.id, tab.id) : draftAiEditor(session.cwd))
              : remoteClient && remoteAiAssist && backend.caps.write
                ? remoteAiEditor(remoteClient, backend.logSessionId, tab.id, tab.harness)
                : null,
            aiEditorUnavailable: local
              ? "Sign in to Claude Code to use the AI editor"
              : remoteAiAssist
                ? (backend.readOnlyReason ?? "Connect to this workspace to use the AI editor")
                : "Update this workspace's runtime to use the AI editor",
            setupRunning: setup?.status === "running" || setup?.status === "pending" || setup?.status === "stopping",
            followUps: backend.changeHeldQueue ? followUps : undefined,
            sendScope,
            tab,
            cwd: local ? session.cwd : undefined,
            // A tab that is not on screen asks its runtime for nothing: on a runtime that answers
            // in order, its command list held up the terminal view of the tab that is (#449).
            commands: local || active ? backend.commands?.(tab) : null,
            files: backend.files?.(),
            people: local ? null : backend.people?.(),
            prs: local ? null : backend.prs?.(),
            remote: !local,
            attachFiles: backend.caps.files,
            busy: working,
            canSteer: composerCanSteer,
            queuedCount: heldQueue.items.length,
            waitsForLimit: limitWaits && !!backend.changeHeldQueue,
            onSendWithTrack: sendWithTrack,
            onAskSideQuestion: askSideQuestionResponder,
            onCancelSideQuestion: canAskSideQuestion ? cancelActiveSideQuestion : undefined,
            onDraftChange,
            onSend: send,
            sentAfter,
            history,
            hasConversation: transcript.turns.length > 0,
            agentHandoff: counterpart ? { id: counterpart.id, name: counterpart.name, run: () => openAgentHandoff(session, tab, counterpart.id) }
              : remoteCounterpart && handOffTo ? { id: remoteCounterpart.id, name: remoteCounterpart.name, run: () => handOffTo({ kind: "continue" }) }
              // Off on this remote session, with why, where a local one offers it (#1289).
              : remoteOther && !handoff && backend.unavailable?.agentHandoff ? { id: remoteOther.id, name: remoteOther.name, unavailable: backend.unavailable.agentHandoff } : undefined,
            // Stop is Escape first; once that went unanswered, the same control ends the process.
            onStop: handleComposerStop,
            stopMode: !interrupts ? "stop" : unanswered ? "force" : "interrupt",
            onSetModel: handleSetModel,
            onSetEffort: handleSetEffort,
            onSetMode: handleSetMode,
            onCycleMode: local && tab.harness === "claude" && backend.cyclePermissionMode
              ? handleLocalCycleMode
              : !local
                ? handleRemoteCycleMode
                : undefined,
            onSetFastMode: tab.harness === "claude" && backend.setFastMode ? handleSetFastMode : undefined,
            onDismissFastModeNotice: backend.dismissFastModeNotice ? handleDismissFastModeNotice : undefined,
            // Only an agent that takes permission modes enforces Plan (G23).
            planMode: !isVendorCloudHarness(tab.harness) && harnesses.find((h) => h.id === tab.harness)?.caps?.permissionModes !== false,
            onSwitchModel: local || canConfigureTab ? handleSwitchModel : undefined,
            pickableProviders: isBotSession ? BOT_PICKABLE_PROVIDERS : null,
            onSwitchRunLocation:
              !isBotSession &&
              cloudHarnessForLocal(baseLocalHarness(tab.harness)) &&
              (local
                ? vendorCloudSupportedOnHost() &&
                  harnesses.some((h) => h.id === baseLocalHarness(tab.harness) && h.available)
                : canConfigureTab &&
                  (isVendorCloudHarness(tab.harness) || runtimeSupportsVendorCloud(runtimeAgents, tab.harness)))
                ? (targetHarness) => {
                    void switchModel({
                      provider: targetHarness,
                      model: targetHarness === CLAUDE_CLOUD_HARNESS ? "" : (tab.model ?? ""),
                      effort: targetHarness === CLAUDE_CLOUD_HARNESS ? null : (tab.effort ?? null),
                      source: "agent",
                    });
                  }
                : undefined,
            runLocationLock: crossAgentBusy ? "Switching where this chat runs…" : null,
            unifiedModels,
            reportedModel: transcript.model,
            turns: transcript.turns,
            compacting: transcript.compacting,
            modelsAreLocal: local,
            modelClient: backend.modelClient,
            workspaceConnecting: !local && runtimeModelsState.loading,
            workspaceError: !local ? runtimeModelsState.error : null,
            onRetryWorkspaceModels: !local ? runtimeModelsState.retry : undefined,
            antigravitySignInRequired: Boolean(!local && antigravityStatus.checked && antigravityStatus.installed && !antigravityStatus.signedIn),
            onAntigravitySignIn:
              cloudParsed && canManageCloudWorkspace
                ? () =>
                    openCloudAntigravitySignInDialog({
                      orgId: cloudParsed.orgId,
                      workspaceId: cloudParsed.workspaceId,
                      name: cloudWorkspaceName,
                      onSignedIn: () => antigravityStatus.refresh(),
                    })
                : undefined,
            contextUsed: transcript.contextUsed ?? tab.contextUsed ?? undefined,
            contextMax: contextMaxForUsage(tab.harness, transcript, tab.contextMax ?? undefined),
            handoffs,
            disabled: !!gate?.blocked || fencedForHandoff,
            disabledPlaceholder: movedPlaceholder,
            // Until the backend answers, the tab's agent, model, effort and mode are the ones Create asked for.
            settingsLockedReason: gate && !gate.mayConfigure ? SETTINGS_LOCKED_REASON : optimistic ? SESSION_STARTING_REASON : null,
            modelLockedReason: handLock.model,
            modeLockedReason: handLock.mode,
            bypassHint: claudeRootModeHint(backend.machineRunsAs, tab.harness),
            settingsNote: settingsNotice === "ignored" ? SETTINGS_IGNORED_REASON : settingsNotice === "pending" ? SETTINGS_WITH_NEXT_MESSAGE : byHandNote,
            settingsNoteWarning: settingsNotice === "ignored",
            canStop: !gate || gate.mayStop,
            disabledReason: composerDisabledReason,
            onDismissDisabledReason: onDismissComposerNotice,
            onStopFirst: stopFirst ? handleStopFirst : undefined,
            heldReason: backend.sendHeldReason ?? null,
            autoFocus: active && focused,
            onOpenCodexTab: counterpart?.id === "codex" ? () => openAgentHandoff(session, tab, "codex")
              : remoteCounterpart?.id === "codex" && handOffTo ? () => handOffTo({ kind: "continue" }) : undefined,
            onAppSlashCommand: canAppSlashCommands ? handleAppSlashCommand : undefined,
            availableAppCommands,
            onContinueOnDevice: deviceHandoffSource && !readOnly && !viewing && !gate?.blocked && (!gate || (gate.mayConfigure && gate.mayStop)) && handoffLock !== "moving" ? handleContinueOnDevice : undefined,
            allowSwarm: local,
            mentionExtras,
          }}
        />
        </>
        )
        }
        </>
      }
    />
    </RecoveryReports.Provider>
  );

  const terminal = (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-chat">
      {/* No bar over a terminal that is working: what it would say (its state, its command line, how the chat
          relates to it) the tab already shows or nobody needs. Its few controls sit in the terminal's corner
          toolbar, shown on hover; only a problem below, such as an exit or an error, takes a row. */}
      <span className="sr-only" data-testid="terminal-view-title">{terminalTab ? "Terminal" : `Terminal view · ${TAB_STATUS_LABEL[tab.status]}`}</span>
      {terminalMode && notice && (
        <div role="alert" className="flex shrink-0 items-start gap-2 bg-warning/10 px-3 py-1.5 text-body text-foreground">
          <span className="min-w-0 flex-1">{notice}</span>
          {stopFirst && <Button size="xs" variant="outline" className="shrink-0" onClick={() => void askToStop()}>Stop session</Button>}
        </div>
      )}
      {terminalCommand && !terminalTab && !pane?.exited && (
        <div className="flex shrink-0 items-center gap-2 bg-veil/60 px-3 py-1.5 text-support text-muted-foreground" data-testid="terminal-command-bar">
          <span className="min-w-0 truncate">
            Running <span className="font-mono text-foreground">/{terminalCommand}</span> in terminal view
          </span>
          <Button
            size="xs"
            variant="outline"
            className="ml-auto gap-1.5"
            onClick={() => {
              setTerminalCommand(null);
              void leaveTerminalView(session, tab);
            }}
          >
            <MessageSquare /> Back to chat
            <KbdGroup keys={keysOf("session.toggleTerminalView")} />
          </Button>
        </div>
      )}
      {pane?.exited && (
        <div className="flex shrink-0 items-center gap-2 bg-warning/10 px-3 py-1.5 text-body text-foreground">
          {terminalTab ? "The shell exited" : "The agent's terminal exited"}{pane.exitCode != null ? ` (${pane.exitCode})` : ""}.
          {terminalTab ? (
            <Button size="xs" variant="outline" className="ml-auto" onClick={() => void startTabAgent(session, tab)}>
              New shell
            </Button>
          ) : (
            <Button size="xs" variant="outline" className="ml-auto" onClick={() => void leaveTerminalView(session, tab)}>
              <MessageSquare /> Back to chat
            </Button>
          )}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <TerminalView
          id={paneId}
          visible={active && terminalMode}
          focused={focused}
          pinned={terminalTab && !!held && !pane?.exited}
          actions={
            <>
              {terminalTab && held && !pane?.exited && (
                <Button size="xs" variant="ghost" disabled={resuming} onClick={() => resume(held)} data-testid="terminal-resume">
                  <Play /> Resume {agentLabel}
                </Button>
              )}
              {live && !recovery && <Button size="xs" variant="ghost" disabled={recovering} onClick={(e) => { actions.pressedWith(inputOf(e)); stop("chat"); }}>Stop session</Button>}
            </>
          }
        />
      </div>
    </div>
  );

  // The same header as a local tab's terminal view; what it attaches to is on the VM.
  const cloudTerminal = remoteTerminal && (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-chat">
      {/* Like the local view: a row only when there is something wrong to say. */}
      <div className={remoteTerminal.client ? "sr-only" : "flex min-h-8 shrink-0 items-center px-3 py-1.5 text-support text-muted-foreground"}>
        <span className="shrink-0 text-foreground" data-testid="cloud-terminal-view-title">
          Terminal view · {remoteTerminal.client ? TAB_STATUS_LABEL[tab.status] : remoteTerminal.comingUp ? "Starting" : remoteTerminal.asleep ? "Stopped" : "Not connected"}
        </span>
      </div>
      <CloudAgentTerminal
        target={remoteTerminal}
        generation={backend.generation}
        tabId={tab.id}
        active={active && terminalMode}
        // Whoever may not send may not type; nor may a driver who cannot approve what the agent asks on its own screen.
        blocked={gate?.blocked ?? backend.readOnlyReason ?? (gate && !gate.mayConfigure ? TERMINAL_APPROVAL_REASON : null)}
        you={collabLive ? (shared?.you ?? null) : null}
      />
    </div>
  );

  // The body sits in a flex column: the chat (`flex-1`) takes the height left
  // under the bars above and scrolls inside it. In a plain block it grew as
  // tall as its transcript and pushed the composer out of the window.
  // `@Name` chips in the transcript (PRO-141), for every reader: oneself included.
  const showLeaseBar =
    collabLive &&
    !!shared?.client &&
    (shared.you?.role !== "manager" ||
      collab.participants.length > 1 ||
      !!lease ||
      (collab.notes[tab.id]?.notes.length ?? 0) > 0);
  const wrap = (body: React.ReactNode) => <AnswerTab value={answerTab}><MentionPeopleContext.Provider value={transcriptPeople}><div className="flex h-full min-h-0 flex-col bg-chat">
    {showLeaseBar && shared?.client && (
      <LeaseBar
        collabKey={shared.key}
        client={shared.client}
        tabId={tab.id}
        lease={lease}
        turnRunning={tabLive}
        you={shared.you}
        notesOpen={notesOpen}
        onToggleNotes={() => setNotesOpen((open) => !open)}
        noteCount={collab.notes[tab.id]?.notes.length ?? 0}
        unreadNotes={collab.unreadNotes[tab.id] ?? 0}
      />
    )}
    {views.waiting[tab.id] && (
      <div role="status" className="flex shrink-0 items-center gap-2 px-4 py-1.5 text-body" data-testid="terminal-view-pending">
        <span className="min-w-0 flex-1">Terminal view will open when Codex finishes this turn. You can interrupt the turn to open it sooner.</span>
        <Button variant="ghost" size="xs" onClick={() => cancelTerminalView(tab.id)}>Stay in chat</Button>
      </div>
    )}
    {viewRefusal && (
      <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-pill-waiting-border px-4 py-1.5 text-body text-foreground" data-testid="terminal-view-refused">
        <span className="min-w-0 flex-1">{viewRefusal}</span>
        <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={() => clearTabViewError(tab.id)}>
          <X />
        </Button>
      </div>
    )}
    {signIn && (signIn.machine ? (
      // A machine's agent signs in there, from its page (21.09), not through an organization's logins.
      <div className="shrink-0 px-3 py-2" data-testid="machine-agent-sign-in">
        <MachineMessage kind="signIn" name={signIn.machine} agent={cloudAgentLabel(tab.harness)} />
      </div>
    ) : (
      <SignInNotice info={{ harness: tab.harness, signIn: signIn.signIn }} organizationId={signIn.organizationId} />
    ))}
    {outbox && <CloudOutbox entries={outbox.entries(tab.id)} nameOf={nameOf} onSendAgain={resendCommand} onDismiss={!readOnly && outbox.dismiss ? dismissCommand : undefined} />}
    {earlier.length > 0 && (
      // The tab held other conversations before this one: another agent was run in its terminal, or the same one on something else.
      <div className="flex shrink-0 items-center gap-2 px-4 py-1.5 text-support text-muted-foreground" data-testid="tab-conversations">
        <History className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">
          {viewing ? `Reading an earlier conversation with ${agentName(viewing.harness)}` : `${earlier.length} earlier conversation${earlier.length === 1 ? "" : "s"} in this tab`}
        </span>
        <DropdownMenu {...conversationsMenu.root}>
          <DropdownMenuTrigger asChild {...conversationsMenu.trigger}>
            <Button size="xs" variant="outline" className="ml-auto shrink-0">Conversations</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[16rem]">
            <DropdownMenuLabel>This tab's conversations</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => setViewing(null)} data-testid="conversation-current">
              <AgentMark id={tab.harness} decorative brand />
              <span className="min-w-0 truncate">{tab.title?.trim() || agentLabel}</span>
              <span className="ml-auto pl-3 text-support text-faint">{terminalTab ? "last" : "current"}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {earlier.map((past) => (
              <DropdownMenuItem
                key={past.id ?? "first"}
                onSelect={() => {
                  setViewing(past);
                  // It is read in the chat, whichever face the tab was showing.
                  if (terminalMode) void leaveTerminalView(session, tab);
                }}
              >
                <AgentMark id={past.harness} decorative brand />
                <span className="min-w-0 truncate">{past.title?.trim() || agentName(past.harness)}</span>
                {past.ended ? <span className="ml-auto pl-3 text-support text-faint">{endedAt(past.ended)}</span> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    )}
    {stopped && !terminalTab && <div role="status" className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-chrome px-4 py-2.5 text-body">
      <span className="min-w-0 flex-1 text-muted-foreground">Session closed. Untracked or remote commands may still be running; verify their outcome before continuing.</span>
      <Button size="sm" disabled={recovering} onClick={(e) => { actions.pressedWith(inputOf(e)); void retry(undefined, "chat"); }}>Resume safely</Button>
      <Button size="sm" variant="outline" disabled={recovering} title={'Send "continue" to the agent in this conversation'} onClick={(e) => { actions.pressedWith(inputOf(e)); void sendContinue("chat"); }}>Continue here</Button>
    </div>}
    {permissionNotice && <p role="status" className="shrink-0 px-4 py-2 text-support text-muted-foreground">{permissionNotice}</p>}
    {terminalMode && recoveryBanner("top")}
    {terminalMode && !terminalTab && <UnsavedChatNotice sessionId={backend.logSessionId} tabId={tab.id} />}
    {canReset && tab.resetBackupId && !live && <div role="status" className="flex items-center gap-2 border-b border-border-subtle bg-chrome px-4 py-2 text-support text-muted-foreground">
      <span>{resetNotice(tab)}</span>
      <Button size="xs" variant="ghost" onClick={() => setResetTarget({ endSeq: null })}>Undo reset</Button>
    </div>}
    {forkNotice(tab) && <div role="status" data-testid="fork-notice" className="flex items-center justify-center border-b border-border-subtle bg-chrome px-4 py-2 text-support text-muted-foreground">
      <ForkedFromLine title={tab.forkedFromTitle!.trim()} detail={typeof tab.forkedFromTurn === "number" ? `· turn ${tab.forkedFromTurn}` : undefined} onOpen={openForkParent} />
    </div>}
    {snippetPrompt !== null && <SaveSnippetDialog prompt={snippetPrompt} onClose={() => setSnippetPrompt(null)} />}
    {local && linkDirOpen && (
      <LinkDirectoryDialog
        open
        currentCwd={session.cwd}
        linkedDirs={tab.addedDirs ?? []}
        onClose={() => setLinkDirOpen(false)}
        onLink={async (dir) => {
          await filesApi.addTabDirectory(session.id, tab.id, dir);
        }}
      />
    )}
    {pendingCrossAgentSwitch && (() => {
      const existingTargetTab = session.tabs.find(
        (candidate) => candidate.id !== tab.id && candidate.harness.trim().toLowerCase() === pendingCrossAgentSwitch.provider,
      );
      return (
        <CrossAgentSwitchDialog
          open
          fromAgent={agentLabel}
          toAgent={harnesses.find((h) => h.id.toLowerCase() === pendingCrossAgentSwitch.provider)?.name ?? agentName(pendingCrossAgentSwitch.provider)}
          fromProvider={tab.harness}
          toProvider={pendingCrossAgentSwitch.provider}
          toModel={pendingCrossAgentSwitch.model ? modelLabel(pendingCrossAgentSwitch.provider, pendingCrossAgentSwitch.model) : null}
          canContinue={local ? mayHandOff : !!handoff}
          handoffOffReason={local ? null : (backend.handoffOffReason ?? null)}
          handoffOffMessage={local ? null : (backend.handoffOffMessage ?? null)}
          busy={crossAgentBusy}
          waking={crossAgentWaking}
          busyAction={crossAgentBusyAction}
          error={crossAgentError}
          onBackToExistingTab={
            existingTargetTab
              ? () => {
                  crossAgentLaunchedRef.current = undefined;
                  crossAgentRequestIdRef.current = null;
                  setPendingCrossAgentSwitch(null);
                  setCrossAgentError(null);
                  selectSessionTab(backend.key, { kind: "agent", id: existingTargetTab.id });
                }
              : undefined
          }
          onContinue={() => void continueCrossAgentDirect()}
          onNewTab={() => {
            if (crossAgentBusyRef.current) return;
            const target = pendingCrossAgentSwitch;
            crossAgentBusyRef.current = true;
            setCrossAgentBusy(true);
            setCrossAgentBusyAction("new-tab");
            setCrossAgentWaking(!local && (!backend.modelClient || backend.modelClient.connection.state !== "connected"));
            setCrossAgentError(null);
            void openCrossAgentTab(target, false).then((err) => {
              crossAgentBusyRef.current = false;
              setCrossAgentBusy(false);
              setCrossAgentWaking(false);
              setCrossAgentBusyAction(null);
              if (err) {
                setCrossAgentError(err);
              } else {
                crossAgentLaunchedRef.current = undefined;
                crossAgentRequestIdRef.current = null;
                setPendingCrossAgentSwitch(null);
                setCrossAgentError(null);
              }
            });
          }}
          onCancel={() => {
            if (crossAgentBusy) return;
            crossAgentLaunchedRef.current = undefined;
            crossAgentRequestIdRef.current = null;
            setPendingCrossAgentSwitch(null);
            setCrossAgentError(null);
          }}
        />
      );
    })()}
    {remoteHandoff && (
      <RemoteHandoffDialog
        key={`${tab.id}:${remoteHandoff.agent}:${remoteHandoff.purpose.kind}`}
        handoff={remoteHandoff.actions}
        source={tab}
        agent={remoteHandoff.agent}
        initialModel={remoteHandoff.model}
        initialEffort={remoteHandoff.effort}
        modelClient={backend.modelClient ?? null}
        purpose={remoteHandoff.purpose}
        where={backend.key.startsWith("machine:") ? "the machine" : "the workspace"}
        onClose={() => setRemoteHandoff(null)}
      />
    )}
    {resetTarget && turnActions && (
      <ResetChatDialog
        reset={(endSeq, resetFiles, confirm, boundary) => turnActions.reset(tab.id, endSeq, resetFiles, confirm, boundary)}
        previewReset={turnActions.previewReset ? (endSeq, boundary) => turnActions.previewReset!(tab.id, endSeq, boundary) : undefined}
        endSeq={resetTarget.endSeq}
        boundary={resetTarget.boundary}
        mode={resetTarget.mode}
        target={resetTarget.target}
        initialPreview={resetTarget.initialPreview}
        agent={agentLabel}
        filesRestored={resetTarget.endSeq === null ? (tab as ResetTab).resetFilesRestored : undefined}
        onSuccess={resetTarget.onConfirmed ? () => resetTarget.onConfirmed!() : undefined}
        onClose={() => {
          resetTarget.onCancelled?.();
          setResetTarget(null);
        }}
        onWarning={setError}
      />
    )}
    {deviceHandoffOpen && deviceHandoffSource && (
      <ContinueOnDeviceDialog
        open
        source={deviceHandoffSource}
        onClose={() => setDeviceHandoffOpen(false)}
        renderModelSelector={({ value, onChange, disabled }) => (
          <ModelSelectionDialog
            value={value}
            onChange={onChange}
            label="Target agent and model"
            placeholder="Keep current agent & model"
            inheritLabel="Keep current"
            allowInherit
            disabled={disabled}
            testId="handoff-model-selection-dialog"
          />
        )}
      />
    )}
    {continueOpen && <ContinuationDialog session={session} source={tab}
      onDelivered={(to) => {
        if (continuationLogin.current === currentLogin.current) cancelLogin();
        continuationLogin.current = null;
        dialogShown.end("submitted");
        continueDone.current?.("ok", { targetSession: to.sessionId, targetTab: to.tabId });
        continueDone.current = null;
      }}
      onClose={() => {
        dialogShown.end("cancelled");
        continueDone.current?.("cancelled");
        continueDone.current = null;
        setContinueOpen(false);
        restoreContinuationLogin();
      }} />}
    {collabLive && notesOpen && shared?.client ? (
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
        <NotesPanel collabKey={shared.key} client={shared.client} tabId={tab.id} onClose={() => setNotesOpen(false)} />
      </div>
    ) : (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
    )}
  </div></MentionPeopleContext.Provider></AnswerTab>;

  // A PTY-first tab keeps its terminal mounted under the chat: the pane holds
  // the live CLI, so unmounting it to show the transcript would throw away the
  // scrollback and resize the agent's window on every toggle. `invisible`
  // rather than `hidden` because the terminal is sized from this laid-out
  // box. The xterm itself is out of the document until the terminal is shown
  // (`TerminalView`), so the CLI's redraws cost nothing while the chat is up.
  if (ptyFirst) {
    return wrap(
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
        <div className={cn("absolute inset-0 flex min-h-0 flex-col", !terminalMode && "invisible")} aria-hidden={!terminalMode}>
          {terminal}
        </div>
        {!terminalMode && <div className="absolute inset-0 z-10 flex min-h-0 flex-col bg-chat">{chat}</div>}
      </div>
    );
  }

  if (terminalMode && cloudTerminal) return wrap(cloudTerminal);
  if (terminalMode) return wrap(terminal);
  return wrap(chat);
}

/**
 * Isolates the 60fps `log.stream` subscription right above `Chat` so text deltas
 * only re-render `Chat` (and the active live `TurnBlock`), leaving `TabView`
 * and its floating `Composer` footer untouched.
 */
function StreamingChat({
  streamSessionId,
  streamTabId,
  ...chatProps
}: Omit<ComponentProps<typeof Chat>, "stream"> & {
  streamSessionId: string;
  streamTabId: string;
}) {
  const stream = useTabLogStream(streamSessionId, streamTabId);
  return <Chat {...chatProps} stream={stream} />;
}

/** Isolates `useDraft(tab.id)` for LocalVmTasks so composer typing never re-renders TabView or Chat. */
function LocalVmTasksWithDraft({ session, tab, conversation, active, readOnly }: {
  session: SessionEntry;
  tab: TabEntry;
  conversation: string | null;
  active: boolean;
  readOnly: boolean;
}) {
  const draft = useDraft(tab.id);
  return <LocalVmTasks session={session} tab={tab} conversation={conversation} active={active} readOnly={readOnly} selectedPrompt={draft} />;
}

/** Isolates `useDraft(tab.id)` + Steer banner + Composer so typing never re-renders TabView/Chat/TurnBlock. */
function TabDraftComposer({ tabId, canSteer, onSteer, heldTray, composerProps }: {
  tabId: string;
  canSteer: boolean;
  onSteer: () => Promise<void>;
  heldTray: React.ReactNode;
  composerProps: Omit<ComponentProps<typeof Composer>, "draft">;
}) {
  const draft = useDraft(tabId);
  const liveFollowUps = usePrefs().followUps;
  const showSteer = canSteer && composerProps.followUps === undefined && liveFollowUps !== "now";
  // A /goal or /swarm is checked as it is sent: it never goes as a steer, which would pass it to the agent as words.
  const steerable = goalCommand(draft) === null && parseSwarmCommand(draft) === null;
  return (
    <>
      {showSteer && draft.trim() && steerable && (
        <div className="mx-auto flex w-full max-w-[var(--conversation-max-width,780px)] items-center gap-2 px-6 text-support text-muted-foreground">
          <span>Send queues it for when the agent pauses.</span>
          <Button size="xs" variant="outline" onClick={() => void onSteer()}>
            Steer now
          </Button>
        </div>
      )}
      {heldTray}
      <Composer
        {...composerProps}
        followUps={composerProps.followUps !== undefined ? liveFollowUps : undefined}
        draft={draft}
      />
    </>
  );
}

/**
 * Why a local "Sign in" / "Sign in again" action cannot start right now.
 * Mirrors the guards in `requestSignIn` so the button is disabled with a clear
 * explanation instead of acting as a silent no-op.
 */
export function localSignInBlockedReason(input: {
  readOnly: boolean;
  worktreeRemoved?: boolean;
  canWrite: boolean;
  readOnlyReason?: string | null;
  gateBlocked?: string | null;
  pendingAsks: number;
  continueOpen: boolean;
  continuationOpen: boolean;
  recovering: boolean;
  signInOpening: boolean;
}): string | null {
  if (input.worktreeRemoved) return "This session’s worktree was removed.";
  if (input.readOnlyReason) return input.readOnlyReason;
  if (input.readOnly || !input.canWrite) return "This session is read-only.";
  if (input.gateBlocked) return input.gateBlocked;
  if (input.pendingAsks > 0) return "Answer the pending request first.";
  if (input.continueOpen || input.continuationOpen) return "Finish or close the open dialog first.";
  if (input.signInOpening) return "Sign-in is already opening.";
  if (input.recovering) return "Another recovery action is in progress.";
  return null;
}
