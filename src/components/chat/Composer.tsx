import { localCommands } from "@/lib/localCommands";
import { getDraft, onDraftInjected } from "@/lib/drafts";
import { captureReviewSend, markReviewsSent, pendingReviews, removeReviewFromChat, restoreReviewSend } from "@/lib/reviewComments";
import { SetupCheckCoach } from "@/components/cloudSetup/SetupCheckCoach";
import { dismissSetupCheckCoach } from "@/lib/setupCheckDraft";
import { ContextPopover } from "./UsagePopovers";
import type { Turn } from "@/lib/transcript";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getPrefs, setPrefs, subscribePrefs } from "@/lib/prefs";
import { ArchiveRestore, ArrowUp, Bookmark, ChevronDown, ChevronUp, CircleAlert, Eye, FileText, FolderOpen, GitFork, Lock, Maximize2, Square, X } from "@/icons";
import { showError } from "@/lib/errorToasts";
import { goalCommand, goalCommandProblem } from "@/lib/goalCommand";
import {
  buildSwarmCoordinatorPrompt,
  deriveSwarmTitle,
  MAX_SWARM_WORKERS,
  notifySwarmLaunched,
  parseSwarmCommand,
  runningAgentsBeforeSwarmLaunch,
  swarmCommandProblem,
  toggleSwarmSlashPrefix,
} from "@/lib/swarmCommand";
import {
  commitSwarmTaskLaunchToStickyConfig,
  resolveEffectiveSwarmConfig,
  resolveSwarmTaskLaunch,
  useCachedOrchestratorSettings,
  useSyncedSwarmStickyConfig,
} from "@/lib/swarmConfig";
import { createSwarm, type SwarmSnapshot } from "@/lib/swarmClient";
import { parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { useRowMenu } from "@/components/ui/useRowMenu";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { Popover } from "radix-ui";
import { AgentMark } from "@/components/AgentMark";
import { getSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import { useDictationContext } from "@/lib/dictationContext";
import { usePromptTextProps } from "@/lib/autocorrect";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { matchesShortcut, joinKeycaps } from "@/lib/shortcuts";
import { EFFORT_LABEL, PERMISSION_MODES, aliasRuns, effortChoices, modeLabel, modelForTab, pendingSettingsNote, pickerMode, prettyModelId, requestAgentSettings, runningModelName, useModels } from "@/lib/models";
import { usePickerModels } from "@/lib/cloudModels";
import { ModelPickerEmpty } from "@/components/chat/ModelPickerEmpty";
import { TranscriptionInputPicker } from "./TranscriptionInputPicker";
import { ModelSwitchConfirm, ModelSwitchNotice } from "./ModelSwitch";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { chooseMode } from "@/lib/dialogs";
import { files as filesApi, type ClaudeSubagent, type FileHit, type FileInput, type ImageInput, type SlashCommand, type TerminalOutputDump } from "@/lib/api";
import { scheduleIdle } from "@/lib/idle";
import { fetchClaudeSubagents, isClaudeSubagentsFresh, peekClaudeSubagents } from "@/lib/startupCache";
import type { TerminalPane } from "@/lib/terminal";
import type { TabEntry } from "@/types/session";
import { DictationStatus, MicButton, useDictationInto, useDictationShortcuts } from "./Dictation";
import { useVoiceModeSession, VoiceModeTray } from "@/components/voice/VoiceModeToggle";
import { PickerMenu, type PickerItem } from "./PickerMenu";
import { APP_SLASH_COMMANDS, buildSlashPickerItems, parseAppSlashCommand, SNIPPET_PREFIX, SWARM_SLASH_COMMAND, type AppSlashCommandName } from "./slashCommands";
import { useCommandChip } from "./CommandChip";
import { useActivePluginSlashCommands, useMarketplacePlugins } from "@/lib/marketplacePluginsState";
import { ALL_PLUGIN_COMMAND_NAMES } from "@/lib/pluginCommandMeta";
import { buildMentionPickerItems, formatPathMention, formatSubagentMention, parseMentionItem } from "./mentionSources";
import { LinkedDirsBar } from "./LinkedDirsBar";
import { FastModeChip, FastModeNoticeBar, supportsFastMode } from "./FastModeControls";
import type { FavouriteModelSlot } from "@/lib/favouriteModels";
import type { ModelSwitchRequest } from "@/lib/favourites";
import { AgentModelMenu, useAgentModelMenu, type AgentModelMenuAgent } from "@/components/models/AgentModelMenu";
import { ComposerModelMenuContent } from "@/components/models/ComposerModelMenuContent";
import { AttachButton, DropHint, useAttachments, type AttachmentDraft } from "./useImageAttachments";
import { subscribeComposerFiles } from "@/lib/browserAnnotations";
import { AttachmentChips } from "./ComposerAttachments";
import { ComposerAiEditor, type AiEditorRangeEdit, type AiEditorSelection } from "./ComposerAiEditor";
import { ComposerHistorySearch } from "./ComposerHistorySearch";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu";
import { RunLocationPicker } from "./RunLocationPicker";
import { ComposerOptionsMenu } from "./ComposerOptionsMenu";
import { CLAUDE_CLOUD_HARNESS, isVendorCloudHarness, localHarnessForCloud } from "@/lib/vendorCloud";
import { composerPlaceholder } from "./composerPlaceholder";
import { nextEffortChoice } from "./ModelPickerSearch";
import { ReviewChips } from "./ReviewChips";
import { RichComposerEditor } from "./RichComposerEditor";
import { SnippetPickerDialog } from "./SnippetPickerDialog";
import { SnippetEditorDialog } from "./SnippetEditorDialog";
import { SnippetVariablesDialog } from "./SnippetVariablesDialog";
import { snippetVariables } from "@/lib/snippetVariables";
import { loadSnippets, matchSnippets, useSnippets, type Snippet } from "@/lib/snippets";
import { useOrganizationSnippets, useSharedSetupsOrg } from "@/lib/sharedSetups";
import type { AiEditorBackend } from "@/lib/aiEdit";
import { beginComposerSend, finishComposerSend, returnToDraft, useComposerSend, withReturned } from "@/lib/composerSends";
import { useComposerHistory } from "./useComposerHistory";
import { usePrMention } from "./usePrMention";
import { tokenAtCaret } from "@/lib/pickers";
import type { ComposerCommandList, ComposerCommands, ComposerFiles, ComposerPrs } from "@/lib/cloudComposer";
import type { ComposerPeople } from "@/lib/mentionSends";
import { matchMentionPeople, mentionText, mentionedPeople, noAccessMessage, withoutMention, type MentionPerson } from "@/lib/mentions";
import { useMentionPeople } from "./useMentionPeople";
import { MentionChips, MentionRefusal, mentionsTooFast, PersonAvatar, personDetail, type MentionRefused } from "./ComposerMentions";
import { useCollab } from "@/lib/cloudCollab";
import {
  createPasteSnippetChip,
  expandPasteChipsForSend,
  expandPasteChipToDraft,
  removePasteChip,
  shouldConvertPasteToChip,
  type PastedSnippetChip,
} from "@/lib/composerChips";
import {
  loadSessionDraftSnapshot,
  popSessionStash,
  saveSessionDraftSnapshot,
  stashRefusal,
  stashSessionDraft,
  useComposerDraftsUnwritten,
  useSessionStashes,
} from "@/lib/composerDrafts";
import {
  defaultTurnTrackForFollowUps,
  resolveTurnTrackAction,
  TurnTrackChip,
  TurnTrackPill,
  turnTrackUsesAlternate,
  type TurnTrackMode,
} from "./TurnTrackPill";
import {
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  getSidekickSettings,
  onSidekickDelegationCompleted,
  resolveEffectiveSidekickRules,
  type DualModelLoadoutSettings,
  type LoadoutSlotIndex,
  type ModelLoadoutSlot,
  type SidekickDelegationCompletedEvent,
  type UnifiedModelChoice,
} from "@/lib/modelLoadouts";
import {
  formatSidekickShortLabel,
  isValidDualModelSettings,
  LeadSidekickLoadoutCard,
  resolveActiveSidekickProfile,
} from "./LeadSidekickLoadoutCard";
import { SidekickDelegationStrip } from "./SidekickDelegationStrip";
import { cancelSideQuestionThread, formatSideAnswerForDraft, type SideQuestionResponder } from "@/lib/sideQuestions";
import { useClaudeStandbyPrewarm } from "@/lib/claudePrewarm";
import { SideQuestionDrawer } from "./SideQuestionDrawer";

const NO_COMMANDS: ComposerCommandList = { commands: [], note: null };

/** Break the line at the caret, through the input event the draft is read from. */
export { insertNewLine } from "./composerTextarea";
import { insertNewLine } from "./composerTextarea";
// Matches the textarea's max-h-60: about ten lines before it scrolls.
const MAX_HEIGHT = 240;
const aiEditorOn = () => getPrefs().aiEditor;
const richComposerOn = () => getPrefs().richComposer;
const autocorrectPrefOn = () => getPrefs().autocorrect;
/** A picker row that is a teammate (PRO-141): their user id follows. */
const PERSON = "person:";
const NO_HISTORY: string[] = [];

/**
 * Circular primary action button (Send / Stop) in the composer toolbar.
 */
const CORNER = "rounded-full";

const CLOUD_MAX_MESSAGE_BYTES = 48 * 1024;
const cloudUtf8Encoder = new TextEncoder();

function encodeUtf8Base64(text: string): string {
  const bytes = cloudUtf8Encoder.encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Screen 14.07's no-access message for the people the server named, by the names the draft used. */
function refusal(noAccess: readonly string[], mentioned: readonly MentionPerson[], people: ComposerPeople): MentionRefused {
  const names = noAccess.map((id) => mentioned.find((person) => person.userId === id)?.name ?? "Someone you mentioned");
  return { kind: "no-access", message: noAccessMessage(names, people.workspaceName()) };
}

/** A one-click next step above the input. */
export type Handoff = { label: string; prompt: string } | { label: string; run: () => void };

/** Agents by the name their models go under in the picker's empty state. */
const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", opencode: "OpenCode" };
// An agent the person added (a custom ACP agent) has the name its harness list entry has.
const agentName = (id: string) => AGENT_NAMES[id] ?? getSessionStore().harnesses.find((harness) => harness.id === id)?.name ?? id;
/** The account an agent signs in with, where it is not the agent's own. */
const SIGN_INS: Record<string, string> = { codex: "ChatGPT" };
/** The picker's Model row when the agent answered with no models. Never the button's label. */
const NONE_FOUND = "None found";
/** The permission chip's word for a mode, shorter than the menu's. */

/**
 * The composer inside a session. Enter sends, Shift+Enter breaks a line.
 * While a turn runs the send button becomes Stop and a new prompt queues.
 * `/` at the start opens the command list; `@` anywhere opens the file list.
 * Any file attaches as a chip, up to 10 a message (PRO-290): images go as
 * image blocks, other files are stored with the session and sent by reference.
 * Up and Down recall the tab's earlier and later messages, as a shell does.
 */

export function Composer({
  attachmentDraft,
  tab,
  sendScope = tab.id,
  cwd,
  commands: givenCommands,
  files: givenFiles,
  people = null,
  prs = null,
  remote = false,
  attachFiles,
  busy,
  setupRunning = false,
  draft,
  onDraftChange,
  onSend,
  followUps,
  sentAfter,
  history = NO_HISTORY,
  onStop,
  onSetModel,
  onSetEffort,
  onSetMode,
  onCycleMode,
  onSetFastMode,
  onDismissFastModeNotice,
  onApplyFavouriteSlot,
  onSwitchModel,
  pickableProviders = null,
  onSwitchRunLocation,
  runLocationLock,
  planMode = true,
  agentHandoff,
  hasConversation = false,
  contextUsed,
  reportedModel,
  modelsAreLocal = true,
  modelClient,
  contextMax,
  turns = NO_TURNS,
  compacting = false,
  handoffs,
  disabledReason,
  onDismissDisabledReason,
  onStopFirst,
  disabled = false,
  disabledPlaceholder,
  heldReason = null,
  settingsLockedReason = null,
  modelLockedReason = null,
  modeLockedReason = null,
  settingsNote = null,
  settingsNoteWarning = false,
  canStop = true,
  stopMode = "stop",
  autoFocus,
  onOpenCodexTab,
  onAppSlashCommand,
  availableAppCommands,
  allowSwarm = false,
  onSwarmCreated,
  mentionExtras,
  beforeSend,
  autoPr,
  mcpStatus,
  aiEditor = null,
  aiEditorUnavailable = null,
  planOpen = false,
  editingHeldIndex = null,
  waking = false,
  onLinkIssue,
  onContinueOnDevice,
  narrow: narrowOverride,
  richEditor: richEditorOverride,
  linkedDirs,
  onRemoveLinkedDir,
  turnTrack,
  onTurnTrackChange,
  canSteer,
  queuedCount = 0,
  waitsForLimit = false,
  onSendWithTrack,
  pasteAsChip = false,
  threadLabels,
  onApplyModelLoadout,
  unifiedModels,
  workspaceConnecting = false,
  workspaceError = null,
  onRetryWorkspaceModels,
  antigravitySignInRequired = false,
  onAntigravitySignIn,
  onAskSideQuestion,
  onCancelSideQuestion,
  bypassHint = null,
}: {
  attachmentDraft?: AttachmentDraft;
  /** Optional MCP status popover trigger rendered in the toolbar (PRO-224). */
  mcpStatus?: ReactNode;
  /** Fixes, restyles or translates the draft. Null where this tab can't use it. */
  aiEditor?: AiEditorBackend | null;
  /** Why this tab has no AI Editor. */
  aiEditorUnavailable?: string | null;
  /** A plan approval card is open above the composer (PRO-208). */
  planOpen?: boolean;
  /** 1-based index of a held follow-up currently being edited (PRO-208). */
  editingHeldIndex?: number | null;
  /** The cloud workspace is waking up; sending opens once it is ready (PRO-208). */
  waking?: boolean;
  /** Open the Link issue dialog for this session from the composer options menu (PRO-208). */
  onLinkIssue?: () => void;
  onContinueOnDevice?: () => void;
  /** Optional width override to force the narrow-composer overflow menu (used by tests). */
  narrow?: boolean;
  /** Optional feature-flag override for the rich inline-chip editor (PRO-205). */
  richEditor?: boolean;
  /** Directories linked to this session (/add-dir, PRO-205 screen 03.17). */
  linkedDirs?: readonly string[];
  /** Remove a linked directory chip (click × or Backspace on empty input). */
  onRemoveLinkedDir?: (dir: string) => void;
  /** Controlled mid-turn track mode (`queue` | `steer` | `interrupt`, PRO-611). */
  turnTrack?: TurnTrackMode;
  /** Called when the user selects a mid-turn follow-up track in `TurnTrackPill`. */
  onTurnTrackChange?: (mode: TurnTrackMode) => void;
  /** False when the active turn cannot accept mid-turn steering (defaults to `!compacting`). */
  canSteer?: boolean;
  /** Optional count of queued/held follow-ups displayed on the Queue pill. */
  queuedCount?: number;
  /** The chat waits for its plan's limit: a message sent now joins the queue, which shows it. */
  waitsForLimit?: boolean;
  /** Optional track-aware send handler invoked when `busy` is true. */
  onSendWithTrack?: (track: TurnTrackMode, text: string, images: ImageInput[], files?: FileInput[]) => Promise<void> | void;
  /** Automatically turn large pasted plain-text snippets into expandable paste chips (PRO-611). */
  pasteAsChip?: boolean;
  /** Optional map of thread ids/slugs to titles for `#thread` inline chip tooltips (PRO-611). */
  threadLabels?: Readonly<Record<string, string>>;
  /** Apply a provider-agnostic 5-slot model loadout (`1..5`, PRO-611). */
  onApplyModelLoadout?: (slot: ModelLoadoutSlot, slotNumber: LoadoutSlotIndex) => void;
  /** Optional cross-provider model choices shown inside the unified loadouts picker. */
  unifiedModels?: readonly UnifiedModelChoice[];
  /** Remote workspace agent discovery is still connecting or retrying (A9). */
  workspaceConnecting?: boolean;
  /** Remote workspace agent discovery failed with an error (A9). */
  workspaceError?: string | null;
  /** Retry remote workspace agent discovery (A9). */
  onRetryWorkspaceModels?: () => void;
  /** Cloud workspace Antigravity requires sign-in (A4). */
  antigravitySignInRequired?: boolean;
  /** Open the cloud Antigravity sign-in dialog (A4). */
  onAntigravitySignIn?: () => void;
  /** Responder powering the ephemeral Side Question drawer without interrupting the main turn (PRO-611). */
  onAskSideQuestion?: SideQuestionResponder;
  /** Best-effort cancel hook for an in-flight side question when the drawer closes or cancels. */
  onCancelSideQuestion?: () => void;
  tab: TabEntry;
  /** Stable backend/tab identity; pending sends survive view replacement. */
  sendScope?: string;
  cwd?: string;
  /** Where the `/` list comes from when the tab does not run in `cwd` on this computer (a cloud tab: its runtime). */
  commands?: ComposerCommands | null;
  /** Where the `@` list comes from for such a tab. Without it and without `cwd` there is no file list. */
  files?: ComposerFiles | null;
  /**
   * Teammates for the `@` list (PRO-141), above the files: a shared cloud
   * session's. A picked person goes in the text as `@Name` and is shown as a
   * chip; once the message is sent, the server is told who (ids only) and
   * they start following the workspace and are notified.
   */
  people?: ComposerPeople | null;
  /**
   * Where the `#` list comes from for such a tab (its runtime's `gh`, #1329).
   * Without it a remote tab has no `#` list; a local tab asks this computer in `cwd`.
   */
  prs?: ComposerPrs | null;
  /**
   * The tab runs on another computer (a cloud workspace, a machine): a file
   * dropped from this one is not mentioned to it by its path here; it is
   * attached, when the tab takes files.
   */
  remote?: boolean;
  /**
   * Files other than images attach (PRO-290; on a machine, PRO-407; in a
   * cloud workspace, #1329). Defaults to `!remote`.
   */
  attachFiles?: boolean;
  busy: boolean;
  setupRunning?: boolean;
  draft: string;
  onDraftChange: (v: string) => void;
  /** `files`: what is attached besides images (PRO-290), passed only when there are any; the caller stores them with the session. */
  onSend: (text: string, images: ImageInput[], alternate?: boolean, files?: FileInput[]) => Promise<void> | void;
  followUps?: "now" | "hold";
  /** The tab's newest event, read as Send is pressed: the sent message's own event comes after it (#727). */
  sentAfter?: () => number;
  /** The messages already sent in this tab, oldest first, for Up and Down to recall (`sentMessages`). */
  history?: string[];
  onStop: () => void;
  onSetModel: (id: string) => void;
  onSetEffort: (e: string | null) => void;
  onSetMode: (m: string) => void;
  /** Cycle permission modes live via Shift+Tab on Claude PTY tabs (PRO-216). */
  onCycleMode?: () => void;
  /** Toggle Claude Fast mode live via `/fast` (PRO-216). */
  onSetFastMode?: (enabled: boolean) => void;
  /** Dismiss a Fast mode credit warning notice (PRO-216). */
  onDismissFastModeNotice?: () => void;
  /** Apply a favourite model slot from the model picker (PRO-219). */
  onApplyFavouriteSlot?: (slot: FavouriteModelSlot) => void;
  /** Unified model switch request from the shared AgentModelMenu (P6/P8). */
  onSwitchModel?: (req: ModelSwitchRequest) => void;
  /** Optional allowlist of provider ids pickable from Favourites and the model menu (e.g. bot-supported agents). */
  pickableProviders?: readonly string[] | null;
  /** Switch between local execution and vendor cloud (`claude` ↔ `claude-cloud`, `codex` ↔ `codex-cloud`). */
  onSwitchRunLocation?: (targetHarness: string) => void;
  /** Tooltip reason when the Local / Cloud picker is disabled. */
  runLocationLock?: string | null;
  /** This agent has a Plan mode it enforces: off, Shift+Tab offers no Plan and nothing is called read-only. */
  planMode?: boolean;
  /**
   * Counterpart agent info used by `ModelPickerEmpty` to note when another agent's models still work.
   * Context handoff itself lives in the session top header bar.
   */
  agentHandoff?: { name: string; id: string; run?: () => void; unavailable?: string };
  hasConversation?: boolean;
  contextUsed?: number;
  /** The full model id the session last said it ran (an alias like `opus` resolved). */
  reportedModel?: string | null;
  /** False for cloud: use modelClient, or aliases only until the workspace answers. */
  modelsAreLocal?: boolean;
  /** The workspace that supplies cloud model choices, while connected. */
  modelClient?: WorkspaceRpcClient | null;
  contextMax?: number;
  turns?: readonly Turn[];
  compacting?: boolean;
  /** One-click next steps above the input: a prompt put in the composer for the reader to send, or (`run`) something the app does itself. */
  handoffs?: Handoff[];
  disabledReason?: string | null;
  /** Optional dismiss handler when `disabledReason` is a transient action notice rather than a hard lock. */
  onDismissDisabledReason?: () => void;
  /** `disabledReason` asks for the agent to be stopped first: its button, beside it. */
  onStopFirst?: () => void;
  /** Nothing can be typed or sent (shown with `disabledReason`); stopping stays with the owner. */
  disabled?: boolean;
  /** What the box says while `disabled`, where that is not because someone else drives the tab. */
  disabledPlaceholder?: string | null;
  /**
   * Typing stays, sending waits (21.09): a machine that is away. The draft is
   * kept as typed and goes nowhere until the person sends it once the machine
   * is back; nothing is queued on this computer. Shown as the input's placeholder.
   */
  heldReason?: string | null;
  /** Set when this reader may not change the model, effort or mode (a shared cloud workspace); the pickers are disabled with it. */
  settingsLockedReason?: string | null;
  /** Set when the model and effort cannot be changed from here whoever asks (an agent started by hand that takes them only at startup, #437). */
  modelLockedReason?: string | null;
  /** The same for the permission mode. */
  modeLockedReason?: string | null;
  /** Optional hint shown beside Full access in the permission menu (e.g. Claude Code running as root). */
  bypassHint?: string | null;
  /** Said under the pickers when a chosen model, effort or mode has not reached the agent yet (a cloud tab: it rides with the next message). */
  settingsNote?: string | null;
  /** The note reports a change that was not applied, rather than one on its way. */
  settingsNoteWarning?: boolean;
  /** False hides Stop (someone else drives this tab, or this reader may only watch). */
  canStop?: boolean;
  /**
   * What `onStop` does now, which is what the control says (#427).
   * `interrupt`: Escape for the agent, and its process stays. `force`: the
   * interrupt went unanswered, so this press ends the process. `stop`: the
   * hard stop where there is no interrupt to send first.
   */
  stopMode?: "interrupt" | "force" | "stop";
  autoFocus?: boolean;
  /** Opens a Codex tab beside this one: offered when a `/goal` is typed to an agent without goals (PRO-380). */
  onOpenCodexTab?: () => void;
  /** Runs a TerminalX app slash command (/clear, /restart, /plan, /fast, /add-dir); return true if handled without sending to the CLI (PRO-211). */
  /** `{ send }`: the command is done, and these words of it are a message to send now. */
  onAppSlashCommand?: (command: AppSlashCommandName, args: string) => Promise<boolean | { send: string }> | boolean | { send: string };
  /** Optional subset of TerminalX app commands to surface in the `/` menu (defaults to all supported for this harness). */
  availableAppCommands?: readonly AppSlashCommandName[];
  /** Enables `/swarm` in the slash menu and submission path for local sessions without switching away from chat. */
  allowSwarm?: boolean;
  /** Called after `/swarm <goal>` creates a live Swarm via `swarm_create` (PRO-616). */
  onSwarmCreated?: (snapshot: SwarmSnapshot) => void;
  /** Extra `@` menu sources and linked-directory controls for local agent tabs (PRO-213). */
  mentionExtras?: {
    shells: readonly TerminalPane[];
    onDumpTerminal: (paneId: string) => Promise<TerminalOutputDump>;
    onNewTerminal?: () => void;
    onOpenLinkDirectory: () => void;
    onRemoveDirectory: (dir: string) => void;
  };
  /** Shown beside the send button: a bot's home chat says where else its replies go (PRO-481, design 23.04). */
  beforeSend?: ReactNode;
  /** The Auto PR menu, told whether the box is too narrow for its words. */
  autoPr?: (narrow: boolean, home?: "bar" | "menu") => ReactNode;
}) {
  const inVendorCloud = isVendorCloudHarness(tab.harness);
  const modelCatalogHarness = inVendorCloud
    ? (localHarnessForCloud(tab.harness) ?? tab.harness)
    : tab.harness;
  const { models: listed, refresh: refreshPickerModels, loaded: modelsLoaded } = usePickerModels(useModels(modelCatalogHarness), !modelsAreLocal, modelClient, modelCatalogHarness);
  const model = modelForTab(listed, tab.model);
  // What may be chosen here, plus what the tab is already on if that is not among them.
  const models = useMemo(() => model && !listed.some((m) => m.id === model.id) ? [...listed, model] : listed, [listed, model?.id]);
  const [caret, setCaret] = useState(0);
  const [retryingModels, setRetryingModels] = useState(false);
  const retryModels = () => {
    setRetryingModels(true);
    void Promise.resolve(refreshPickerModels()).finally(() => setRetryingModels(false));
  };
  // The agent listed nothing: the session's own model is still named, but there is nothing to choose.
  const noModels = listed.length === 0;
  const commandSource = useMemo(() => givenCommands ?? (cwd ? localCommands(cwd, tab.harness) : null), [givenCommands?.key, cwd, tab.harness]);
  const [commandList, setCommandList] = useState<ComposerCommandList>(() => commandSource?.known() ?? NO_COMMANDS);
  const firstLoad = useRef<ComposerCommands | null>(null);
  const commands: SlashCommand[] = Array.isArray(commandList?.commands) ? commandList.commands : [];
  const fileSource = useMemo<ComposerFiles | null>(
    () => givenFiles ?? (cwd ? { key: cwd, search: (query, limit) => filesApi.search(cwd, query, limit) } : null),
    [givenFiles?.key, cwd],
  );
  const [fileHits, setFileHits] = useState<FileHit[]>([]);
  const [subagents, setSubagents] = useState<ClaudeSubagent[]>(() =>
    cwd && tab.harness === "claude" ? (peekClaudeSubagents(cwd) ?? []) : [],
  );
  const [terminalMenuExpanded, setTerminalMenuExpanded] = useState(false);
  const peopleList = useMentionPeople(people?.orgId, people?.selfUserId);
  const mentioning = !!people && peopleList.length > 0;
  const collab = useCollab(people?.collabKey ?? "");
  // Draft mentions resolve against the roster: a recalled or restored draft gets its chips back too.
  const draftMentions = useMemo(() => (mentioning ? mentionedPeople(draft, peopleList) : []), [mentioning, draft, peopleList]);
  const [mentionRefused, setMentionRefused] = useState<MentionRefused | null>(null);
  const [oversizedText, setOversizedText] = useState<string | null>(null);
  const [checkingMentions, setCheckingMentions] = useState(false);
  const runningAppCommandRef = useRef(false);
  const [highlight, setHighlight] = useState<{ list: string | null; row: number }>({ list: null, row: 0 });
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const sending = !!useComposerSend(sendScope).pending;
  // A send outlives its composer: one that fails after this one has gone puts its message back in the saved draft.
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The model and permission pickers open on a click and an accessibility press too.
  const { query: modelQuery, setQuery: setModelQuery, searchInputRef: modelSearchRef, resetQuery: resetModelQuery } = useAgentModelMenu();
  const modelMenu = useRowMenu({
    onOpenChange: (open) => {
      if (open) {
        void refreshPickerModels();
      } else {
        resetModelQuery();
      }
    },
  });
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [sidekickSettings, setSidekickSettingsState] = useState<DualModelLoadoutSettings>(DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS);
  const [sidekickLoadoutOpen, setSidekickLoadoutOpen] = useState(false);
  const [sidekickDelegations, setSidekickDelegations] = useState<SidekickDelegationCompletedEvent[]>([]);
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(getSidekickSettings())
      .then((loaded) => {
        if (!cancelled && isValidDualModelSettings(loaded)) {
          setSidekickSettingsState(loaded);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    setSidekickDelegations([]);
  }, [tab.id]);
  useEffect(() => {
    if (!sidekickSettings.enabled) {
      setSidekickDelegations([]);
      return;
    }
    return onSidekickDelegationCompleted((event) => {
      if (event.tabId && event.tabId !== tab.id) return;
      setSidekickDelegations((prev) => [...prev.slice(-2), event]);
    });
  }, [sidekickSettings.enabled, tab.id]);
  const activeSidekickProfile = useMemo(
    () => resolveActiveSidekickProfile(sidekickSettings),
    [sidekickSettings],
  );
  const effectiveSidekickRules = useMemo(
    () => resolveEffectiveSidekickRules(sidekickSettings),
    [sidekickSettings],
  );
  const activeSidekickLabel = useMemo(
    () => formatSidekickShortLabel(activeSidekickProfile),
    [activeSidekickProfile],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      // clientWidth stays in CSS layout pixels under documentElement.style.zoom > 1.
      const width = el.clientWidth || el.getBoundingClientRect?.().width || 0;
      if (width > 0) setContainerWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const measuredNarrow = containerWidth > 0 && containerWidth < 460;
  const isNarrow = narrowOverride ?? measuredNarrow;
  const initialNonPlanMode = pickerMode(tab.permissionMode)?.id;
  const lastNonPlanMode = useRef<string | null>(
    initialNonPlanMode && initialNonPlanMode !== "plan" ? initialNonPlanMode : null,
  );
  const lastTabIdForMode = useRef(tab.id);
  useEffect(() => {
    const currentMode = pickerMode(tab.permissionMode)?.id;
    if (lastTabIdForMode.current !== tab.id) {
      lastTabIdForMode.current = tab.id;
      lastNonPlanMode.current = currentMode && currentMode !== "plan" ? currentMode : null;
      return;
    }
    if (currentMode && currentMode !== "plan") lastNonPlanMode.current = currentMode;
  }, [tab.id, tab.permissionMode]);
  // A model picked mid-chat waits for the reader's word (the prompt cache is rebuilt); once given, it can be undone.
  const [confirmModel, setConfirmModel] = useState<string | null>(null);
  const [switched, setSwitched] = useState<{ to: string; from: string } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const textProps = usePromptTextProps();
  const richComposerPref = useSyncExternalStore(subscribePrefs, richComposerOn, richComposerOn);
  const useRichEditor = richEditorOverride ?? richComposerPref;
  // A file dropped from this computer can be mentioned only to an agent that runs here.
  const mentionDropped = !remote;
  const attach = useAttachments({ sharedDraft: attachmentDraft, textareaRef: ref, draft, onDraftChange, mentionFiles: mentionDropped, anyFile: attachFiles ?? !remote });
  // Accept annotated browser screenshots sent from BrowserView to this tab's composer (PRO-250).
  useEffect(() => subscribeComposerFiles(tab.id, (queued) => { void attach.addInputs(queued); }), [tab.id, attach.addInputs]);
  // Refused chips stay above the draft but are never sent, and alone do not make a message.
  const sendable = useMemo(() => attach.attachments.filter((a) => !a.refused), [attach.attachments]);

  // Grow with content, up to ~10 lines. Tabs that are not selected stay
  // mounted under display: none, where scrollHeight reads 0; a measurement
  // taken there must not stick, or the box collapses to its padding once the
  // tab is shown. Keep the intrinsic one-row height instead and measure again
  // when the textarea is actually laid out.
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el || !(el instanceof HTMLTextAreaElement)) return;
    const previous = el.style.height;
    const previousOverflow = el.style.overflowY;
    el.style.overflowY = "hidden";
    el.style.height = "0px";
    const content = el.scrollHeight;
    if (content > 0) {
      el.style.height = Math.min(content, MAX_HEIGHT) + "px";
      el.style.overflowY = content > MAX_HEIGHT ? "auto" : "hidden";
    } else {
      el.style.height = previous;
      el.style.overflowY = previousOverflow;
    }
  }, []);

  // autoFocus follows the selected tab, so a switch re-fits before paint.
  useLayoutEffect(fit, [fit, draft, autoFocus, useRichEditor]);

  // Focus and place caret at the end when external review comments or image annotations inject into this tab's draft (PRO-612).
  useEffect(() => {
    let rafId = 0;
    const off = onDraftInjected(tab.id, () => {
      if (disabled) return;
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const el = ref.current;
        if (!el || disabled || ("disabled" in el && el.disabled)) return;
        el.focus({ preventScroll: true });
        const end = el.value.length;
        el.setSelectionRange(end, end);
        setCaret(end);
        fit();
      });
    });
    return () => {
      cancelAnimationFrame(rafId);
      off();
    };
  }, [tab.id, disabled, fit]);

  // A hidden textarea is laid out at 0×0. The observer fires when it gains a
  // box and when its width changes (lines re-wrap). Resizing the observed
  // element inside its own notification is reported as an observer loop and
  // deferred a frame regardless, so take that frame explicitly.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !(el instanceof HTMLTextAreaElement)) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [fit, useRichEditor]);

  // Until the web fonts settle the fallback face measures short, and the
  // explicit height hides that from the observer; fit once more when they do.
  useEffect(() => {
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) fit();
    });
    return () => {
      cancelled = true;
    };
  }, [fit]);

  useEffect(() => {
    if (autoFocus) ref.current?.focus({ preventScroll: true });
  }, [autoFocus, tab.id]);

  // Slash commands come from the harness once per directory (a cloud tab's, from its runtime).
  useEffect(() => {
    if (!commandSource) {
      setCommandList(NO_COMMANDS);
      return;
    }
    const known = commandSource.known();
    setCommandList(known ?? NO_COMMANDS);
    let cancelled = false;
    firstLoad.current = commandSource;
    const settled = () => {
      if (firstLoad.current === commandSource) firstLoad.current = null;
    };
    commandSource
      .load()
      .then((list) => {
        if (!cancelled) setCommandList(list);
      })
      .catch(() => {})
      .finally(settled);
    return () => {
      cancelled = true;
    };
  }, [commandSource]);

  const dictationContext = useDictationContext(tab.id, cwd, remote, draft, caret);
  const dictation = useDictationInto(tab.id, draft, onDraftChange, ref, dictationContext);
  useDictationShortcuts(dictation, !!autoFocus);
  // A send asked for while dictating, held until the mic has closed (see `send`).
  const [sendAfterDictation, setSendAfterDictation] = useState<{ alternate: boolean; stage: "waiting" | "ready" } | null>(null);
  const keysOf = useShortcutKeycaps();

  const token = useMemo(() => tokenAtCaret(draft, caret), [draft, caret]);
  const tokenKey = token ? `${token.kind}:${token.start}` : null;
  // A list that came back empty or failed (a cloud tab's CLI had not answered yet) is asked for
  // again when the reader starts a command; a source that already has its list answers from it.
  const startingCommand = token?.kind === "slash" && commands.length === 0;
  useEffect(() => {
    // Its first reading is still on its way: that answer is the one to wait for.
    if (!startingCommand || !commandSource || firstLoad.current === commandSource) return;
    let cancelled = false;
    commandSource
      .load()
      .then((list) => {
        if (!cancelled && list.commands.length) setCommandList(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [startingCommand, commandSource]);
  const recall = useComposerHistory({
    id: tab.id,
    history,
    draft,
    onDraftChange,
    field: ref,
    // A recalled `/command` or `@file` is a message, not a search: its menu stays shut until the reader types.
    onRecall: (text) => {
      const recalled = tokenAtCaret(text, text.length);
      setCaret(text.length);
      setDismissedToken(recalled ? `${recalled.kind}:${recalled.start}` : null);
    },
  });
  // A remote tab's `#` list is its runtime's: a picked pull request's context file is read there and attached as a file.
  const prSource = remote ? (attach.imagesOnly ? null : prs) : (cwd ?? null);
  const prMention = usePrMention(!disabled && dismissedToken !== tokenKey ? prSource : null, draft, caret, onDraftChange, ref, setCaret, { onAttachFile: (file) => void attach.addInputs([file]) });
  // Local prompt snippets under $TERMINALX_HOME/snippets (PRO-238 / PRO-379), offered via `;keyword`, `/keyword`, and `⌘;`.
  // PRO-154: the organization's shared snippets appear alongside your own, marked with its name.
  const ownSnippets = useSnippets();
  const orgSnippets = useOrganizationSnippets();
  const snippetOrg = useSharedSetupsOrg();
  const snippets = useMemo<(Snippet & { hint?: string })[]>(() => [
    ...ownSnippets,
    ...orgSnippets
      .filter((shared) => !ownSnippets.some((own) => own.keyword === shared.keyword))
      .map((shared) => ({ id: `org:${shared.id}`, name: snippetOrg?.name ?? "Organization", keyword: shared.keyword, body: shared.body, hint: snippetOrg?.name ?? "Organization" })),
  ], [ownSnippets, orgSnippets, snippetOrg]);
  useEffect(() => {
    void loadSnippets();
  }, []);
  const marketplacePlugins = useMarketplacePlugins();
  const pluginCommands = useActivePluginSlashCommands(marketplacePlugins);
  const remoteSwarmClient = remote && modelClient?.hasCapability("swarm/1") ? modelClient : null;
  const swarmCommandShown = Boolean(allowSwarm || onSwarmCreated || remoteSwarmClient || (!remote && onAppSlashCommand));
  const hasAppCommands = !!onAppSlashCommand && (!availableAppCommands || availableAppCommands.length > 0);
  const pickerOpen =
    !!token &&
    token.kind !== "pr" &&
    dismissedToken !== tokenKey &&
    (token.kind === "mention"
      ? (!!fileSource || !!mentionExtras || mentioning)
      : token.kind === "snippet"
        ? snippets.length > 0
        : hasAppCommands || swarmCommandShown || commands.length > 0 || pluginCommands.length > 0 || snippets.length > 0 || !!commandList?.note);

  // Reset terminal output drill-down when the `@` token closes or changes.
  useEffect(() => {
    if (token?.kind !== "mention") setTerminalMenuExpanded(false);
  }, [token?.kind, tokenKey]);

  // Discover Claude sub-agents for the `@` menu on Claude tabs only (PRO-213), cached SWR per repo.
  useEffect(() => {
    if (!mentionExtras || !cwd || tab.harness !== "claude") {
      setSubagents([]);
      return;
    }
    const cached = peekClaudeSubagents(cwd);
    if (cached) setSubagents(cached);
    if (isClaudeSubagentsFresh(cwd)) return;
    let cancelled = false;
    const run = () => {
      fetchClaudeSubagents(cwd)
        .then((found) => !cancelled && setSubagents(found))
        .catch(() => !cancelled && !cached && setSubagents([]));
    };
    if (token?.kind === "mention") {
      run();
      return () => { cancelled = true; };
    }
    const cancelIdle = scheduleIdle(run, 150);
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [cwd, tab.harness, !!mentionExtras, token?.kind === "mention"]);

  // File hits follow the query, lightly debounced.
  useEffect(() => {
    if (!token || token.kind !== "mention" || !fileSource) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      fileSource
        .search(token.query, 30)
        .then((h) => !cancelled && setFileHits(h))
        .catch(() => {});
    }, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [token?.kind, token?.query, fileSource]);

  const items: PickerItem[] = useMemo(() => {
    if (!token) return [];
    if (token.kind === "snippet") {
      return matchSnippets(snippets, token.query).map((snippet) => ({
        id: `${SNIPPET_PREFIX}${snippet.id}`,
        label: `;${snippet.keyword}`,
        detail: snippet.body.split("\n")[0],
        hint: snippet.name !== snippet.keyword ? snippet.name : "Snippet",
        icon: <Bookmark className="size-3.5" />,
      }));
    }
    if (token.kind === "slash") {
      return buildSlashPickerItems({
        harness: tab.harness,
        query: token.query,
        commands,
        snippets,
        pluginCommands,
        includeAppCommands: !!onAppSlashCommand,
        availableAppCommands,
        includeSwarmCommand: swarmCommandShown,
        fastEnabled: tab.fastMode === true,
      });
    }
    const baseMentions = buildMentionPickerItems({
      harness: tab.harness,
      query: token.query,
      shells: mentionExtras?.shells ?? [],
      subagents,
      fileHits: fileSource ? fileHits : [],
      terminalExpanded: terminalMenuExpanded,
      includeExtras: !!mentionExtras,
    });
    if (!mentioning || terminalMenuExpanded) return baseMentions;
    // People first, then files (design 13.02).
    const here = collab.participants;
    const persons: PickerItem[] = matchMentionPeople(peopleList, token.query).map((person) => ({
      id: `${PERSON}${person.userId}`,
      label: person.name,
      detail: personDetail(person, here.find((p) => p.userId === person.userId), tab.id),
      icon: <PersonAvatar person={person} online={here.some((p) => p.userId === person.userId)} />,
      section: "People",
      stacked: true,
    }));
    return [...persons, ...baseMentions.map((entry) => (entry.group ? entry : { ...entry, section: "Files" }))];
  }, [token, tab.harness, tab.fastMode, tab.id, commands, pluginCommands, fileHits, fileSource, snippets, onAppSlashCommand, availableAppCommands, allowSwarm, onSwarmCreated, remote, swarmCommandShown, mentionExtras, subagents, terminalMenuExpanded, mentioning, peopleList, collab.participants]);

  // The highlighted row belongs to the list it was chosen in: another token, or a list of another
  // length, starts at its first row. That is read off while rendering, never reset in an effect. A
  // reset in an effect runs a task after the new rows are on screen, and undid an arrow pressed in
  // between (the key was answered, then the late reset put the highlight back).
  const listKey = `${tokenKey}|${items.length}`;
  const highlighted = highlight.list === listKey ? highlight.row : 0;
  const setHighlighted = useCallback(
    (next: number | ((row: number) => number)) =>
      setHighlight((was) => {
        const row = was.list === listKey ? was.row : 0;
        return { list: listKey, row: typeof next === "function" ? next(row) : next };
      }),
    [listKey],
  );

  // A snippet with `{{values}}` to ask for, and the part of the draft it replaces.
  const [filling, setFilling] = useState<{ text: string; start: number; end: number } | null>(null);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [creatingSnippet, setCreatingSnippet] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const placeInDraft = useCallback((next: string, position: number) => {
    onDraftChange(next);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(position, position);
      setCaret(position);
    });
  }, [onDraftChange]);

  const insertSnippet = useCallback((snippet: Snippet, replaceStart?: number, replaceEnd?: number) => {
    const start = replaceStart ?? ref.current?.selectionStart ?? caret;
    const end = replaceEnd ?? ref.current?.selectionEnd ?? start;
    if (snippetVariables(snippet.body).length) {
      setFilling({ text: snippet.body, start, end });
      return;
    }
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    placeInDraft(before + snippet.body + after, before.length + snippet.body.length);
  }, [caret, draft, placeInDraft]);

  const complete = useCallback(
    (item: PickerItem) => {
      if (!token) return;
      if (token.kind === "mention" && mentionExtras) {
        const action = parseMentionItem(item.id);
        if (action.kind === "expand-terminals") {
          setTerminalMenuExpanded(true);
          return;
        }
        if (action.kind === "add-dir") {
          // Clear the typed `@...` token and open the Link a folder or session picker.
          const before = draft.slice(0, token.start);
          const after = draft.slice(caret);
          placeInDraft(before + after, before.length);
          mentionExtras.onOpenLinkDirectory();
          return;
        }
        if (action.kind === "terminal") {
          setTerminalMenuExpanded(false);
          const start = token.start;
          const end = caret;
          void mentionExtras.onDumpTerminal(action.paneId).then(
            (dump) => {
              if (dump.empty || !dump.path) {
                showError("No terminal output in this shell yet.", undefined, { title: "Nothing to attach", copy: false });
                return;
              }
              const insertion = formatPathMention(dump.path);
              const current = latestDraft.current;
              const next = current.slice(0, start) + insertion + current.slice(end);
              placeInDraft(next, start + insertion.length);
            },
            (err) => showError("Couldn't attach terminal output", err),
          );
          return;
        }
        if (action.kind === "subagent") {
          const insertion = formatSubagentMention(action.name);
          const before = draft.slice(0, token.start);
          const after = draft.slice(caret);
          placeInDraft(before + insertion + after, before.length + insertion.length);
          return;
        }
      }
      const snippet = (token.kind === "slash" || token.kind === "snippet") && item.id.startsWith(SNIPPET_PREFIX)
        ? snippets.find((saved) => `${SNIPPET_PREFIX}${saved.id}` === item.id)
        : undefined;
      if (snippet) {
        insertSnippet(snippet, token.start, caret);
        return;
      }
      const person = item.id.startsWith(PERSON) ? peopleList.find((candidate) => `${PERSON}${candidate.userId}` === item.id) : undefined;
      const replacement = person ? `${mentionText(person)} ` : token.kind === "slash" ? `/${item.id} ` : formatPathMention(item.id);
      const before = draft.slice(0, token.start);
      const after = draft.slice(caret);
      const next = before + replacement + after;
      onDraftChange(next);
      const pos = before.length + replacement.length;
      requestAnimationFrame(() => {
        const el = ref.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(pos, pos);
          setCaret(pos);
        }
      });
    },
    [token, draft, caret, onDraftChange, snippets, insertSnippet, mentionExtras, placeInDraft, peopleList],
  );

  const [reviewReceiptError, setReviewReceiptError] = useState<{ message: string; retry: () => Promise<void> } | null>(null);
  // "/goal" with nothing after it was pressed in a Codex chat: it stays, said wrong, until the text changes (PRO-380, 03.20).
  const [emptyGoal, setEmptyGoal] = useState(false);
  const goalMissing = emptyGoal && isEmptyGoal(draft);
  const [swarmError, setSwarmError] = useState<"empty" | "invalid_workers" | null>(null);
  const currentSwarmProblem = swarmError ? swarmCommandProblem(draft, !!sendable.length) : null;
  const swarmAllowed = !remote || allowSwarm || !!onSwarmCreated || !!remoteSwarmClient;
  const orchestratorSettings = useCachedOrchestratorSettings(!remote && swarmAllowed);
  const sessionStore = getSessionStore();
  // Cache the session lookup by sessions array reference and tab id so typing and
  // frequent composer renders do not linearly scan every session and tab each time.
  const swarmSessionCacheRef = useRef<{
    sessions: typeof sessionStore.sessions;
    tabId: string;
    session: (typeof sessionStore.sessions)[number] | undefined;
  } | null>(null);
  if (
    !swarmSessionCacheRef.current ||
    swarmSessionCacheRef.current.sessions !== sessionStore.sessions ||
    swarmSessionCacheRef.current.tabId !== tab.id
  ) {
    swarmSessionCacheRef.current = {
      sessions: sessionStore.sessions,
      tabId: tab.id,
      session: sessionStore.sessions.find((s) => s.tabs.some((t) => t.id === tab.id)),
    };
  }
  const swarmSession = swarmSessionCacheRef.current.session;
  const rawSwarmSessionId = swarmSession?.id ?? sessionStore.selectedSessionId ?? undefined;
  const parsedCloudSwarmSession = rawSwarmSessionId ? parseCloudWorkspaceKey(rawSwarmSessionId) : null;
  const parsedMachineSwarmSession = rawSwarmSessionId ? parseMachineKey(rawSwarmSessionId) : null;
  const runtimeSwarmSessionId =
    parsedCloudSwarmSession?.sessionId ?? parsedMachineSwarmSession?.sessionId ?? undefined;
  const remoteSwarmProjectId = parsedMachineSwarmSession?.projectId ?? undefined;
  const swarmSessionId = remote ? runtimeSwarmSessionId : rawSwarmSessionId;
  const swarmScopeKey = swarmSessionId ?? `tab:${tab.id}`;
  const stickyRemoteTarget = useMemo(
    () => (remote ? { client: modelClient ?? null, remote: true } : undefined),
    [remote, modelClient],
  );
  const stickySwarm = useSyncedSwarmStickyConfig(swarmScopeKey, stickyRemoteTarget);
  const effectiveSwarm = useMemo(
    () =>
      resolveEffectiveSwarmConfig({
        global: orchestratorSettings,
        projectPath: remote ? null : (swarmSession?.projectPath ?? cwd ?? null),
        session: stickySwarm,
      }),
    [orchestratorSettings, remote, swarmSession?.projectPath, cwd, stickySwarm],
  );
  const showAiEditor = useSyncExternalStore(subscribePrefs, aiEditorOn, aiEditorOn);
  const autocorrectOn = useSyncExternalStore(subscribePrefs, autocorrectPrefOn, autocorrectPrefOn);
  const contextQuotaIndicator = useSyncExternalStore(subscribePrefs, () => getPrefs().contextQuotaIndicator, () => getPrefs().contextQuotaIndicator);
  const commandNames = useMemo(
    () => new Set([...ALL_PLUGIN_COMMAND_NAMES, ...commands.map((c) => c.name), ...pluginCommands.map((c) => c.name)]),
    [commands, pluginCommands],
  );
  const skillNames = useMemo(
    () =>
      new Set([
        ...ALL_PLUGIN_COMMAND_NAMES,
        ...commands.filter((c) => c.source === "skill" || c.source === "user" || c.source === "plugin").map((c) => c.name),
        ...pluginCommands.map((c) => c.name),
      ]),
    [commands, pluginCommands],
  );
  // A leading `/command ` known here shows as a chip in the plain textarea (the rich editor draws its own).
  const chipSources = useMemo(() => {
    const sources = new Map<string, "app" | SlashCommand["source"]>();
    for (const name of ALL_PLUGIN_COMMAND_NAMES) sources.set(name, "plugin");
    for (const cmd of commands) sources.set(cmd.name, cmd.source);
    for (const cmd of pluginCommands) sources.set(cmd.name, "plugin");
    if (onAppSlashCommand) {
      for (const cmd of APP_SLASH_COMMANDS) {
        if (!availableAppCommands || availableAppCommands.includes(cmd.name)) sources.set(cmd.name, "app");
      }
    }
    if (swarmCommandShown) sources.set(SWARM_SLASH_COMMAND.name, "app");
    return sources;
  }, [commands, pluginCommands, onAppSlashCommand, availableAppCommands, swarmCommandShown]);
  const chipNames = useMemo(() => new Set(chipSources.keys()), [chipSources]);
  const commandChip = useCommandChip({
    field: ref,
    draft,
    known: chipNames,
    sourceOf: (name) => chipSources.get(name) ?? chipSources.get(name.toLowerCase()),
    enabled: !useRichEditor,
    onDraftChange,
    onCaret: setCaret,
  });
  const [aiEditorOpen, setAiEditorOpen] = useState(false);
  const [aiEditorSelection, setAiEditorSelection] = useState<AiEditorSelection | null>(null);
  const lastSelectionRef = useRef<AiEditorSelection | null>(null);
  // What Apply replaced, for its one step of Undo while the draft is still what it wrote.
  const [aiApplied, setAiApplied] = useState<{ before: string; after: string; label: string; nativeUndo?: boolean } | null>(null);
  // After dictation finishes, offer Fix with AI Editor without ever auto-applying.
  const [dictationFixOffer, setDictationFixOffer] = useState(false);
  const prevDictatingRef = useRef(false);
  useEffect(() => {
    const wasDictating = prevDictatingRef.current;
    prevDictatingRef.current = dictation.dictating;
    if (wasDictating && !dictation.dictating && draft.trim() && showAiEditor && aiEditor) {
      setDictationFixOffer(true);
    }
    if (dictation.dictating) setDictationFixOffer(false);
  }, [dictation.dictating, draft, showAiEditor, aiEditor]);

  const captureAiEditorSelection = useCallback((): AiEditorSelection | null => {
    const el = ref.current;
    if (el) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? start;
      if (end > start && end <= draft.length) {
        const text = draft.slice(start, end);
        if (text.trim()) return { start, end, text };
      }
    }
    const cached = lastSelectionRef.current;
    if (cached && cached.end <= draft.length && draft.slice(cached.start, cached.end) === cached.text && cached.text.trim()) {
      return cached;
    }
    return null;
  }, [draft]);

  const setAiEditorOpenWithSelection = useCallback((next: boolean) => {
    if (next) {
      setAiEditorSelection(captureAiEditorSelection());
      setDictationFixOffer(false);
    } else {
      setAiEditorSelection(null);
    }
    setAiEditorOpen(next);
  }, [captureAiEditorSelection]);

  /**
   * Apply an AI Editor change through the editor's own undo history so Ctrl+Z
   * restores the original draft natively (execCommand("insertText") for textarea,
   * CodeMirror transaction for rich composer).
   */
  const applyAiEditToComposer = useCallback((fullText: string, range?: AiEditorRangeEdit): boolean => {
    const el = ref.current as (HTMLTextAreaElement & { replaceRange?: (start: number, end: number, insert: string) => boolean }) | null;
    const start = range ? range.start : 0;
    const end = range ? range.end : draft.length;
    const replacement = range ? range.replacement : fullText;
    let nativeUndo = false;
    if (el) {
      el.focus({ preventScroll: true });
      if (typeof el.replaceRange === "function") {
        nativeUndo = el.replaceRange(start, end, replacement);
      } else if (el instanceof HTMLTextAreaElement && typeof document.execCommand === "function") {
        el.setSelectionRange(start, end);
        try {
          nativeUndo = document.execCommand("insertText", false, replacement) && el.value === fullText;
        } catch {
          nativeUndo = false;
        }
      }
    }
    if (!nativeUndo) onDraftChange(fullText);
    return nativeUndo;
  }, [draft.length, onDraftChange]);
  // PRO-611: per-session paste-as-chip snippets, stashed drafts, turn track, and side questions.
  const [pasteChips, setPasteChips] = useState<PastedSnippetChip[]>(() => loadSessionDraftSnapshot(tab.id)?.pasteChips ?? []);
  const [expandedPasteId, setExpandedPasteId] = useState<string | null>(null);
  const sessionStashes = useSessionStashes(tab.id);
  const [sideQuestionOpen, setSideQuestionOpen] = useState(false);
  const toggleSideQuestion = useCallback(() => {
    setSideQuestionOpen((prev) => {
      if (prev) {
        onCancelSideQuestion?.();
        cancelSideQuestionThread(tab.id);
      }
      return !prev;
    });
  }, [onCancelSideQuestion, tab.id]);
  const [localTurnTrackOverride, setLocalTurnTrackOverride] = useState<TurnTrackMode | null>(null);
  useEffect(() => {
    setLocalTurnTrackOverride(null);
  }, [followUps, turnTrack, tab.id]);
  const hasExplicitTurnTrack = turnTrack !== undefined || localTurnTrackOverride !== null;
  const activeTurnTrack: TurnTrackMode = turnTrack ?? localTurnTrackOverride ?? defaultTurnTrackForFollowUps(followUps);
  const setTurnTrack = useCallback(
    (next: TurnTrackMode) => {
      if (turnTrack === undefined) setLocalTurnTrackOverride(next);
      onTurnTrackChange?.(next);
    },
    [turnTrack, onTurnTrackChange],
  );
  const effectiveCanSteer = canSteer ?? !compacting;
  const showTurnTrackPill =
    busy &&
    !disabled &&
    !heldReason &&
    (followUps !== undefined || turnTrack !== undefined || onTurnTrackChange !== undefined || onSendWithTrack !== undefined);

  useEffect(() => {
    setAiEditorOpen(false);
    setAiEditorSelection(null);
    setAiApplied(null);
    setDictationFixOffer(false);
    setHistoryOpen(false);
    setSnippetsOpen(false);
    setFilling(null);
    setExpandedPasteId(null);
    setSideQuestionOpen(false);
    setPasteChips(loadSessionDraftSnapshot(tab.id)?.pasteChips ?? []);
  }, [tab.id]);

  const pastesUnwritten = useComposerDraftsUnwritten() && pasteChips.length > 0;
  /** Why the draft in the field could not be stashed; it goes with the next change to it. */
  const [stashRefused, setStashRefused] = useState<string | null>(null);
  useEffect(() => setStashRefused(null), [tab.id, draft, pasteChips]);

  // Keep paste-as-chip snippets persisted across session switches & reloads.
  const hadPersistedPasteChips = useRef(false);
  useEffect(() => {
    if (pasteChips.length > 0) {
      hadPersistedPasteChips.current = true;
      saveSessionDraftSnapshot(tab.id, draft, pasteChips);
    } else if (hadPersistedPasteChips.current) {
      hadPersistedPasteChips.current = false;
      saveSessionDraftSnapshot(tab.id, "", []);
    }
  }, [tab.id, draft, pasteChips]);

  const handleBoxPaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      if (pasteAsChip && !disabled) {
        const dt = event.clipboardData;
        const files = dt?.files ? Array.from(dt.files) : [];
        const plain = files.length === 0 ? (dt?.getData("text/plain") ?? "") : "";
        const html = dt?.getData("text/html") ?? "";
        if (plain && !/<table\b/i.test(html) && shouldConvertPasteToChip(plain)) {
          event.preventDefault();
          event.stopPropagation();
          setPasteChips((prev) => [...prev, createPasteSnippetChip(plain, { existingCount: prev.length })]);
          return;
        }
      }
      attach.dropZoneProps.onPaste?.(event);
    },
    [pasteAsChip, disabled, attach.dropZoneProps],
  );

  const stashCurrentDraft = useCallback(() => {
    if (disabled) return;
    const result = stashSessionDraft(tab.id, draft, pasteChips);
    if (!result.ok) return setStashRefused(stashRefusal(tab.id, result.reason));
    onDraftChange("");
    setPasteChips([]);
    setExpandedPasteId(null);
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
  }, [disabled, tab.id, draft, pasteChips, onDraftChange]);

  const restoreLatestStash = useCallback(() => {
    if (disabled) return;
    const restored = popSessionStash(tab.id);
    if (!restored) return;
    onDraftChange(restored.text);
    setPasteChips(restored.pasteChips);
    setExpandedPasteId(null);
    requestAnimationFrame(() => {
      ref.current?.focus({ preventScroll: true });
      ref.current?.setSelectionRange(restored.text.length, restored.text.length);
      setCaret(restored.text.length);
    });
  }, [disabled, tab.id, onDraftChange]);

  const handleApplyModelLoadout = useCallback(
    (slot: ModelLoadoutSlot, slotNumber: LoadoutSlotIndex) => {
      if (onApplyModelLoadout) {
        onApplyModelLoadout(slot, slotNumber);
        return;
      }
      if (onApplyFavouriteSlot && (slot.provider === "claude" || slot.provider === "codex")) {
        onApplyFavouriteSlot({
          agent: slot.provider,
          model: slot.model,
          effort: slot.effort,
          fast: false,
        });
        return;
      }
      onSetModel(slot.model);
      if (slot.effort !== null) onSetEffort(slot.effort);
    },
    [onApplyModelLoadout, onApplyFavouriteSlot, onSetModel, onSetEffort],
  );

  const unifiedModelChoices = useMemo<UnifiedModelChoice[]>(() => {
    if (unifiedModels && unifiedModels.length > 0) return [...unifiedModels];
    return models.map((m) => ({
      provider: m.harness || tab.harness,
      model: m.id,
      label: m.label,
      efforts: m.efforts,
      defaultEffort: m.defaultEffort,
      description: m.description,
    }));
  }, [unifiedModels, models, tab.harness]);

  // `override`: the text to send when the draft state has not caught up with it yet.
  const send = useCallback(async (alternate = false, override?: string) => {
    let rawText = override ?? draft;
    let text = expandPasteChipsForSend(rawText, pasteChips).trim();
    // What was typed while an app command ran: it stays when the command's words are sent.
    let typedMeanwhile = "";
    let expectedDraftAfterCommand: string | null = null;
    // Sending means the reader is done talking. The mic closes first and the
    // message goes once the recogniser has put its last words in the draft:
    // sent now, those words would be left out, or land in the cleared draft.
    if (override === undefined && dictation.dictating) {
      // Already finishing (the mic toggled off): asking again would stop nothing.
      if (dictation.state.phase !== "finishing") dictation.stop();
      setSendAfterDictation({ alternate, stage: "waiting" });
      return;
    }
    if ((!text && !sendable.length) || disabled || heldReason || prMention.attaching || checkingMentions || runningAppCommandRef.current) return;
    if (remote && text && cloudUtf8Encoder.encode(text).length > CLOUD_MAX_MESSAGE_BYTES) {
      setOversizedText(text);
      return;
    }
    if (oversizedText !== null) setOversizedText(null);
    if (!sendable.length && !pasteChips.length && onAppSlashCommand) {
      const appCommand = parseAppSlashCommand(text);
      if (appCommand && (!availableAppCommands || availableAppCommands.includes(appCommand.name))) {
        // Cleared before it runs: a restart takes seconds, and what is typed meanwhile is the next message.
        onDraftChange("");
        ref.current?.focus({ preventScroll: true });
        runningAppCommandRef.current = true;
        let handled: Awaited<ReturnType<typeof onAppSlashCommand>>;
        try {
          handled = await onAppSlashCommand(appCommand.name, appCommand.args);
        } finally {
          runningAppCommandRef.current = false;
        }
        if (handled === true) return;
        const now = mounted.current ? latestDraft.current : getDraft(tab.id);
        typedMeanwhile = now === rawText ? "" : now;
        if (handled) rawText = text = handled.send;
        // Until it is sent it stands in the composer, as any message does.
        const restored = withReturned(typedMeanwhile, rawText);
        expectedDraftAfterCommand = restored;
        onDraftChange(restored);
      }
    }
    const swarmLaunch = resolveSwarmTaskLaunch({
      text,
      hasAttachments: !!sendable.length,
      swarmAllowed,
      effectiveConfig: effectiveSwarm,
    });
    if (swarmLaunch !== null) {
      const problem = swarmCommandProblem(text, !!sendable.length);
      if (problem) {
        setSwarmError(problem);
        return;
      }
      setSwarmError(null);
      const parsedSwarm = swarmLaunch.parsed;
      const store = getSessionStore();
      const session = store.sessions.find((s) => s.tabs.some((t) => t.id === tab.id));
      const launchRawSessionId = session?.id ?? store.selectedSessionId ?? undefined;
      const launchParsedCloud = launchRawSessionId ? parseCloudWorkspaceKey(launchRawSessionId) : null;
      const launchParsedMachine = launchRawSessionId ? parseMachineKey(launchRawSessionId) : null;
      const sessionId = remote
        ? (launchParsedCloud?.sessionId ?? launchParsedMachine?.sessionId ?? undefined)
        : launchRawSessionId;
      const projectId = remote ? (launchParsedMachine?.projectId ?? remoteSwarmProjectId) : undefined;
      const launchScopeKey = sessionId ?? `tab:${tab.id}`;
      const launchSwarm = async (forceNewTask = false) => {
        try {
          const coordinatorAgent = parsedSwarm.coordinatorAgent ?? (tab.harness?.trim() || undefined);
          const coordinatorModel = parsedSwarm.coordinatorModel ?? (tab.model?.trim() || undefined);
          const coordinatorEffort = parsedSwarm.coordinatorEffort ?? (tab.effort?.trim() || undefined);
          const localRootDir = parsedSwarm.rootDir || cwd || ".";
          const explicitRemoteRootDir = parsedSwarm.rootDir?.trim() || undefined;
          const snapshot = await createSwarm(
            {
              title: deriveSwarmTitle(parsedSwarm.goal, parsedSwarm.title),
              goal: parsedSwarm.goal,
              ...(remoteSwarmClient
                ? explicitRemoteRootDir
                  ? { rootDir: explicitRemoteRootDir }
                  : {}
                : { rootDir: localRootDir }),
              ...(coordinatorAgent ? { coordinatorAgent } : {}),
              ...(coordinatorModel ? { coordinatorModel } : {}),
              ...(coordinatorEffort ? { coordinatorEffort } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(projectId ? { projectId } : {}),
              tabId: tab.id,
              newTask: true,
              ...(forceNewTask ? { force: true } : {}),
            },
            remoteSwarmClient ?? undefined,
          );
          notifySwarmLaunched(snapshot, launchRawSessionId ?? sessionId);
          commitSwarmTaskLaunchToStickyConfig(
            launchScopeKey,
            parsedSwarm,
            remoteSwarmClient ?? undefined,
          );
          onSwarmCreated?.(snapshot);

          const effectiveRootDir = snapshot.rootDir || (remoteSwarmClient ? explicitRemoteRootDir : localRootDir);
          const coordinatorPrompt = buildSwarmCoordinatorPrompt(parsedSwarm, {
            swarmId: snapshot.swarmId,
            tabAgent: coordinatorAgent ?? null,
            tabModel: coordinatorModel ?? null,
            tabEffort: coordinatorEffort ?? null,
            title: snapshot.title,
            rootDir: effectiveRootDir,
          });
          const images = attach.setAside();
          onDraftChange("");
          if (pasteChips.length > 0) {
            setPasteChips([]);
            setExpandedPasteId(null);
          }
          ref.current?.focus({ preventScroll: true });
          try {
            if (images.files.length) {
              await onSend(coordinatorPrompt, images.images, false, images.files);
            } else {
              await onSend(coordinatorPrompt, images.images);
            }
            images.settle(true);
          } catch (sendError) {
            images.settle(false);
            throw sendError;
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (!forceNewTask && /working|active/i.test(msg)) {
            showError(
              "Agents of the last team are still working. Stop them to start the new task, or cancel to keep them running.",
              error,
              {
                title: "The last team is still working",
                copy: false,
                key: `swarm-workers-active:${tab.id}`,
                actions: [{ label: "Stop them and start the new task", run: () => { void launchSwarm(true); } }],
              },
            );
            return;
          }
          showError("Couldn't start the team", error);
        }
      };

      const running = runningAgentsBeforeSwarmLaunch(
        session?.tabs ?? [tab],
        tab.id,
        busy || tab.status === "in_progress",
      );
      if (running.currentTabRunning || running.otherRunningTabs.length > 0) {
        const otherCount = running.otherRunningTabs.length;
        const detail =
          running.currentTabRunning && otherCount > 0
            ? `This tab and ${otherCount} other background ${otherCount === 1 ? "agent is" : "agents are"} still running. Starting a team now may interrupt running work. Your /swarm command is still in the composer.`
            : running.currentTabRunning
              ? "This tab is still running an active turn. Starting a team now may interrupt running work. Your /swarm command is still in the composer."
              : `${otherCount} background ${otherCount === 1 ? "agent" : "agents"} in this session ${otherCount === 1 ? "is" : "are"} still running. Your /swarm command is still in the composer.`;
        showError(detail, undefined, {
          title: "Agents are still running",
          copy: false,
          key: `swarm-running-agents:${tab.id}`,
          actions: [{ label: "Start the team anyway", run: () => { void launchSwarm(true); } }],
        });
        return;
      }

      await launchSwarm();
      return;
    }
    const goalProblem = goalCommandProblem(text, tab.harness, !!sendable.length, commands);
    if (goalProblem) {
      // Goals are Codex's (#256): a bare "/goal" says nothing to set, and another agent has none to set.
      if (goalProblem === "empty") {
        setEmptyGoal(true);
        return;
      }
      if (goalProblem === "unsupported") {
        const name = tab.title?.trim();
        showError(`${name ? `“${name}”` : "This tab"} runs ${agentName(tab.harness)}, which has no goals. Your text is still in the composer`, undefined, {
          title: "Goals work in Codex tabs only",
          icon: "target",
          copy: false,
          key: `goal-codex-only:${tab.id}`,
          actions: onOpenCodexTab ? [{ label: "Open a Codex tab", icon: "bot", run: onOpenCodexTab }] : undefined,
        });
        return;
      }
    }
    // Everyone mentioned must be able to watch the workspace, or nothing is sent and nobody is told (PRO-141).
    const mentioned = people && mentioning ? mentionedPeople(text, peopleList) : [];
    if (people && mentioned.length) {
      setCheckingMentions(true);
      let noAccess: string[];
      try {
        noAccess = await people.check(mentioned.map((person) => person.userId), tab.id);
      } catch (error) {
        setMentionRefused({ kind: mentionsTooFast(error) ? "too-fast" : "unchecked" });
        return;
      } finally {
        if (mounted.current) setCheckingMentions(false);
      }
      if (noAccess.length) {
        setMentionRefused(refusal(noAccess, mentioned, people));
        return;
      }
      // Typed into while the check ran: that newer draft is the reader's, not this send's.
      const expectedDraft = expectedDraftAfterCommand !== null ? expectedDraftAfterCommand.trim() : text;
      if (override === undefined && expandPasteChipsForSend(latestDraft.current, pasteChips).trim() !== expectedDraft) return;
    }
    setMentionRefused(null);
    const previews = sendable.flatMap((a) => (a.image && a.previewUrl ? [{ url: a.previewUrl, name: a.name }] : []));
    const fileNames = sendable.flatMap((a) => (a.file ? [{ name: a.name, ...(a.size != null ? { size: a.size } : {}) }] : []));
    const afterSeq = sentAfter?.() ?? 0;
    // When the user hasn't explicitly picked a TurnTrackPill mode, keep the default direct send path
    // whenever followUps is unconfigured (e.g. cloud tabs without heldQueue) or followUps === "now"
    // without live steering support (preserves #727 Sending… + onSend).
    const useDefaultDirectSend =
      busy &&
      !hasExplicitTurnTrack &&
      !alternate &&
      (followUps === undefined || (followUps === "now" && !effectiveCanSteer));
    const resolvedAction = useDefaultDirectSend
      ? "send"
      : resolveTurnTrackAction({
          busy,
          track: activeTurnTrack,
          alternateModifier: alternate,
          canSteer: effectiveCanSteer,
          followUps,
        });
    // Enqueued follow-ups go directly into HeldQueueTray rather than rendering a transient SendingMessage bubble.
    const pendingPayload =
      (busy && resolvedAction === "queue") || (!busy && waitsForLimit)
        ? null
        : { text, images: previews, ...(fileNames.length ? { files: fileNames } : {}), pressedAt: Date.now(), afterSeq };
    const operation = beginComposerSend(sendScope, pendingPayload, afterSeq);
    if (!operation) return;
    dismissSetupCheckCoach(tab.id);
    // The message goes to the chat at once, drawn as sending, and the composer
    // is free for the next one (#727): what was set aside to send a recalled
    // message comes back, or nothing. Failing, the message comes back here.
    const reviewSend = captureReviewSend(tab.id, text);
    setSwitched(null);
    const completeHistory = recall.captureSend();
    // Bind this send's learnable correction before the draft is cleared.
    const learnOnSuccess = dictation.prepareSend(text);
    const sentPasteChips = pasteChips;
    onDraftChange(completeHistory() || typedMeanwhile);
    if (sentPasteChips.length > 0) {
      setPasteChips([]);
      setExpandedPasteId(null);
    }
    const images = attach.setAside();
    ref.current?.focus({ preventScroll: true });
    const effectiveAlternate = alternate
      ? true
      : busy && activeTurnTrack !== defaultTurnTrackForFollowUps(followUps)
        ? turnTrackUsesAlternate(resolvedAction === "send" ? activeTurnTrack : resolvedAction, followUps)
        : false;
    try {
      if (busy && onSendWithTrack && resolvedAction !== "send") {
        await onSendWithTrack(resolvedAction, text, images.images, images.files.length ? images.files : undefined);
      } else if (images.files.length) {
        // Files go with their own argument; a message without any is sent exactly as before.
        await onSend(text, images.images, effectiveAlternate, images.files);
      } else if (effectiveAlternate) {
        await onSend(text, images.images, true);
      } else {
        await onSend(text, images.images);
      }
    } catch (error) {
      // Back in the composer; into the tab's saved draft once this one has gone.
      if (mounted.current) {
        const back = withReturned(latestDraft.current, rawText.trim() || text);
        if (back !== latestDraft.current) onDraftChange(back);
        if (sentPasteChips.length > 0) setPasteChips(sentPasteChips);
      } else returnToDraft(tab.id, text);
      restoreReviewSend(tab.id, text, reviewSend);
      images.settle(false);
      // Keep terminal failure with the same owner so a remounted tab sees it.
      finishComposerSend(sendScope, operation, error);
      return;
    }
    images.settle(true);
    if (people && mentioned.length) {
      // Ids only, once the message has its own id in the transcript. Access lost since the check: nobody was told.
      void people.record(mentioned.map((person) => person.userId), tab.id, text, afterSeq).then((noAccess) => {
        if (noAccess.length && mounted.current) setMentionRefused(refusal(noAccess, mentioned, people));
      }, (error: unknown) => {
        // Sent, but over the mention budget: the sender is told nobody was.
        if (mentionsTooFast(error) && mounted.current) setMentionRefused({ kind: "not-delivered" });
      });
    }
    void markReviewsSent(reviewSend).catch((error) => {
      if (mounted.current) setReviewReceiptError({ retry: () => markReviewsSent(reviewSend), message: String(error) });
    });
    // Learning belongs to this accepted send even if a newer draft is visible.
    learnOnSuccess();
    finishComposerSend(sendScope, operation);
  }, [draft, pasteChips, sendable, attach, disabled, heldReason, prMention.attaching, onSend, onSendWithTrack, busy, waitsForLimit, hasExplicitTurnTrack, activeTurnTrack, effectiveCanSteer, followUps, sentAfter, onDraftChange, recall.captureSend, sendScope, tab.id, tab.harness, tab.title, tab.model, cwd, commands, onOpenCodexTab, onAppSlashCommand, availableAppCommands, allowSwarm, onSwarmCreated, remote, swarmAllowed, effectiveSwarm, remoteSwarmClient, remoteSwarmProjectId, dictation.prepareSend, dictation.dictating, dictation.state.phase, dictation.stop, people, mentioning, peopleList, checkingMentions]);

  useEffect(() => {
    if (!sendAfterDictation || dictation.dictating) return;
    // The last words were written into the draft as the mic closed, and reach
    // `draft` (and so `send`) one render later.
    if (sendAfterDictation.stage === "waiting") {
      setSendAfterDictation({ ...sendAfterDictation, stage: "ready" });
      return;
    }
    setSendAfterDictation(null);
    void send(sendAfterDictation.alternate);
  }, [sendAfterDictation, dictation.dictating, send]);

  const voiceMode = useVoiceModeSession({
    disabled,
    turns,
    onSubmitTranscript: (transcript) => {
      void send(false, transcript);
    },
  });

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!useRichEditor && commandChip.onKeyDown(e)) return;
    if (e.nativeEvent.isComposing) return;
    // Screen 03.17: Backspace on an empty composer removes the last linked-directory chip.
    if (e.key === "Backspace" && !draft && linkedDirs?.length && onRemoveLinkedDir) {
      e.preventDefault();
      onRemoveLinkedDir(linkedDirs[linkedDirs.length - 1]);
      return;
    }
    if (prMention.onKeyDown(e)) return;
    if (pickerOpen && items.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlighted((h) => (h + 1) % items.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlighted((h) => (h - 1 + items.length) % items.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        complete(items[highlighted]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (terminalMenuExpanded) {
          setTerminalMenuExpanded(false);
        } else {
          setDismissedToken(tokenKey);
        }
        return;
      }
    } else if (pickerOpen && e.key === "Escape") {
      e.preventDefault();
      if (terminalMenuExpanded) setTerminalMenuExpanded(false);
      else setDismissedToken(tokenKey);
      return;
    }
    if (e.key === "Backspace" && !draft && !sendable.length && mentionExtras && tab.addedDirs?.length) {
      e.preventDefault();
      mentionExtras.onRemoveDirectory(tab.addedDirs[tab.addedDirs.length - 1]);
      return;
    }
    // An open menu owns the arrows (the pickers above, the model and permission menus); dictation owns the draft.
    if (!pickerOpen && !prMention.open && !modelMenu.open && !modeMenuOpen && !dictation.dictating && recall.onKeyDown(e)) return;
    if (!pickerOpen && !prMention.open && !modelMenu.open && !modeMenuOpen && !disabled && !modeLock && (onCycleMode || canPlanMode) && matchesShortcut(e.nativeEvent, "composer.togglePlanMode")) {
      e.preventDefault();
      if (isPlanMode) {
        exitPlanMode();
      } else if (onCycleMode) {
        onCycleMode();
      } else {
        chooseMode(tab.harness, "plan", onSetMode);
      }
      return;
    }
    if (!disabled && !modelLock && onSetFastMode && supportsFastMode(tab.harness, model?.id ?? tab.model) && matchesShortcut(e.nativeEvent, "composer.toggleFastMode")) {
      e.preventDefault();
      onSetFastMode(!(tab.fastMode === true));
      return;
    }
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "z" &&
      aiApplied &&
      aiApplied.after === draft &&
      !aiApplied.nativeUndo
    ) {
      e.preventDefault();
      onDraftChange(aiApplied.before);
      setAiApplied(null);
      return;
    }
    if (showAiEditor && aiEditor && draft.trim() && !dictation.dictating && matchesShortcut(e.nativeEvent, "composer.aiEditor")) {
      e.preventDefault();
      setAiEditorOpenWithSelection(true);
      return;
    }
    if (onAskSideQuestion && !disabled && !dictation.dictating && matchesShortcut(e.nativeEvent, "composer.sideQuestion")) {
      e.preventDefault();
      toggleSideQuestion();
      return;
    }
    if (!dictation.dictating && matchesShortcut(e.nativeEvent, "composer.historySearch")) {
      e.preventDefault();
      setHistoryOpen(true);
      return;
    }
    if (!disabled && !dictation.dictating && matchesShortcut(e.nativeEvent, "composer.snippets")) {
      e.preventDefault();
      setSnippetsOpen(true);
      return;
    }
    if (!disabled && matchesShortcut(e.nativeEvent, "composer.pastePaths")) {
      e.preventDefault();
      void attach.pasteCopiedPaths();
      return;
    }
    if (!disabled && !modelLock && matchesShortcut(e.nativeEvent, "composer.openModelPicker")) {
      e.preventDefault();
      modelMenu.root.onOpenChange(true);
      requestAnimationFrame(() => modelSearchRef.current?.focus({ preventScroll: true }));
      return;
    }
    if (!disabled && !modelLock && matchesShortcut(e.nativeEvent, "composer.cycleEffort")) {
      const nextEffort = nextEffortChoice(efforts, tab.effort, model?.defaultEffort);
      if (nextEffort) {
        e.preventDefault();
        onSetEffort(nextEffort);
        return;
      }
    }
    // PRO-611: Cmd+S / Ctrl+S stashes the current draft, or restores the newest stash when empty.
    if (
      !disabled &&
      !dictation.dictating &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "s"
    ) {
      if (draft.trim() || pasteChips.length > 0) {
        e.preventDefault();
        stashCurrentDraft();
        return;
      }
      if (sessionStashes.length > 0) {
        e.preventDefault();
        restoreLatestStash();
        return;
      }
    }
    if (matchesShortcut(e.nativeEvent, "composer.send")) {
      e.preventDefault();
      void send();
      return;
    }
    if (followUps && matchesShortcut(e.nativeEvent, "composer.sendAlternate")) {
      e.preventDefault();
      void send(true);
      return;
    }
    // Enter that is not Send already breaks the line; any other key for New line has to do it itself.
    if (matchesShortcut(e.nativeEvent, "composer.newLine") && e.key !== "Enter") {
      e.preventDefault();
      insertNewLine(e.currentTarget);
    }
  };

  const alternateKeys = joinKeycaps(keysOf("composer.sendAlternate"));
  const sendLabel = !busy
    ? "Send"
    : activeTurnTrack === "queue"
      ? "Queue until the turn ends"
      : activeTurnTrack === "interrupt"
        ? "Send now"
        : followUps === "hold"
          ? "Hold until the turn ends"
          : "Send";
  const sendHint = busy && followUps && alternateKeys
    ? `${sendLabel} · ${alternateKeys} ${followUps === "hold" ? "sends now" : "holds until the turn ends"}`
    : sendLabel;
  const basePlaceholder = composerPlaceholder({
    busy,
    followUps,
    disabled,
    disabledPlaceholder,
    waking,
    heldReason,
    planOpen,
    editingHeldIndex,
  });
  const currentHarnessLower = tab.harness.trim().toLowerCase();
  const menuAgents = useMemo<AgentModelMenuAgent[]>(() => {
    const seen = new Set<string>();
    const out: AgentModelMenuAgent[] = [];
    const add = (id: string) => {
      const lower = id.trim().toLowerCase();
      if (!lower || seen.has(lower)) return;
      seen.add(lower);
      out.push({
        id: lower,
        name: agentName(lower),
        available: true,
        ...(lower === "antigravity" && antigravitySignInRequired
          ? { signInRequired: true, onSignIn: onAntigravitySignIn }
          : {}),
      });
    };
    add(tab.harness);
    for (const c of unifiedModelChoices) add(c.provider);
    return out;
  }, [tab.harness, unifiedModelChoices, antigravitySignInRequired, onAntigravitySignIn]);
  const listedModelIds = useMemo(
    () => (modelsAreLocal ? null : new Set(listed.map((choice) => choice.id))),
    [modelsAreLocal, listed],
  );
  const modelSearchHint = joinKeycaps(keysOf("composer.openModelPicker"));
  const sideQuestionShortcutHint = joinKeycaps(keysOf("composer.sideQuestion"));
  const cycleEffortHint = joinKeycaps(keysOf("composer.cycleEffort"));
  const snippetsShortcutHint = joinKeycaps(keysOf("composer.snippets"));
  const canPlanMode = planMode && PERMISSION_MODES.some((m) => m.id === "plan");
  const startMention = useCallback(() => {
    const sep = draft && !/\s$/.test(draft) ? " " : "";
    const next = draft + sep + "@";
    onDraftChange(next);
    setDismissedToken(null);
    requestAnimationFrame(() => {
      ref.current?.focus({ preventScroll: true });
      ref.current?.setSelectionRange(next.length, next.length);
      setCaret(next.length);
    });
  }, [draft, onDraftChange]);
  const startSlash = useCallback(() => {
    const next = draft.startsWith("/") ? draft : draft ? `/${draft}` : "/";
    onDraftChange(next);
    setDismissedToken(null);
    requestAnimationFrame(() => {
      ref.current?.focus({ preventScroll: true });
      const pos = next === "/" ? 1 : next.length;
      ref.current?.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  }, [draft, onDraftChange]);
  const swarmDraftActive =
    swarmAllowed && parseSwarmCommand(expandPasteChipsForSend(draft, pasteChips)) !== null;
  const toggleSwarmDraft = useCallback(() => {
    const next = toggleSwarmSlashPrefix(latestDraft.current);
    onDraftChange(next);
    setSwarmError(null);
    setDismissedToken(null);
    ref.current?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      ref.current?.setSelectionRange(next.length, next.length);
      setCaret(next.length);
    });
  }, [onDraftChange]);
  // The model picker's label, and its tooltip: the whole of it when the button has to truncate.
  // An alias reads as the version it is running, once someone has said which.
  const noModelsFound = noModels && modelsLoaded && !retryingModels;
  const isClaudeCloud = tab.harness.trim().toLowerCase() === CLAUDE_CLOUD_HARNESS;
  // It keeps the session's own model when the agent lists none: "None found" is said in the menu, not here.
  const modelName = isClaudeCloud
    ? "Claude Cloud"
    : model ? runningModelName(model, reportedModel) : tab.model ? prettyModelId(tab.model) : "Model";
  const runs = model ? aliasRuns(model, reportedModel) : null;
  const effortName = !isClaudeCloud && tab.effort && (noModels || model?.efforts.length) ? (EFFORT_LABEL[tab.effort] ?? tab.effort) : null;
  // A level the agent reported that this model's list does not carry is still the one in use.
  const efforts = effortChoices(model, tab.effort);
  // The pickers show what the agent is running. A choice it has not confirmed yet is said beside them, not shown as made.
  // A switch said with its Undo below is not said twice.
  const pendingNote = pendingSettingsNote(switched && tab.requestedModel === switched.to ? { ...tab, requestedModel: null } : tab, models, busy);
  const modelTitle = isClaudeCloud
    ? "Claude Cloud chooses its own model."
    : `Model: ${model?.alias ? `${model.label} (latest${runs ? `, running ${prettyModelId(runs)}` : ""})` : modelName}${effortName ? ` · ${effortName}` : ""}`;
  const permissionLabel = modeLabel(tab.permissionMode);
  const modelLock = settingsLockedReason ?? modelLockedReason ?? (isClaudeCloud ? "Claude Cloud chooses its own model." : null);
  const modeLock = settingsLockedReason ?? modeLockedReason;
  // The picker's own id for the tab's mode; none when the agent reported one the picker does not offer (#417).
  const pickedMode = pickerMode(tab.permissionMode)?.id;
  const isPlanMode = pickedMode === "plan" || tab.permissionMode === "plan";
  const canExitPlanMode = !disabled && !modeLock;
  const planShortcut = onCycleMode || canPlanMode ? keysOf("composer.togglePlanMode") : undefined;
  const planShortcutHint = joinKeycaps(planShortcut ?? []);
  const exitPlanMode = () => {
    chooseMode(tab.harness, lastNonPlanMode.current ?? "manual", onSetMode);
  };
  const placeholder =
    isPlanMode &&
    !planOpen &&
    !busy &&
    !disabled &&
    !waking &&
    !heldReason &&
    !(editingHeldIndex != null && editingHeldIndex > 0)
      ? "Describe what you want to plan…"
      : basePlaceholder;
  const showTurnTrackInline = showTurnTrackPill && !isNarrow && (containerWidth === 0 || containerWidth >= 580);
  const steerDisabledReason = compacting ? "Steering is unavailable while compacting context" : undefined;
  // Once there is a conversation, a new model rebuilds the prompt cache: asked first. Before the first turn it applies at once.
  const midChat = hasConversation || history.length > 0 || busy;
  useClaudeStandbyPrewarm({
    enabled: !midChat && !remote && !disabled && !setupRunning && tab.harness.trim().toLowerCase() === "claude" && !!cwd,
    draft,
    cwd,
    model: tab.model ?? null,
    permissionMode: tab.permissionMode ?? null,
    effort: tab.effort ?? null,
  });
  const labelOf = (id: string) => models.find((m) => m.id === id)?.label ?? prettyModelId(id);
  const pickModel = (id: string) => {
    if (id === model?.id) return;
    if (midChat) setConfirmModel(id);
    else onSetModel(id);
  };
  const handleSwitchModel = (req: ModelSwitchRequest) => {
    if (onSwitchModel) {
      onSwitchModel(req);
      return;
    }
    const normalizedProvider = req.provider.trim().toLowerCase();
    if (normalizedProvider === currentHarnessLower) {
      if (req.model) pickModel(req.model);
      if (req.effort !== null) onSetEffort(req.effort);
      if (req.fast !== undefined && onSetFastMode && normalizedProvider === "claude") {
        onSetFastMode(req.fast);
      }
      return;
    }
    handleApplyModelLoadout(
      {
        provider: normalizedProvider,
        model: req.model,
        effort: req.effort,
        label: prettyModelId(req.model),
      },
      1,
    );
  };
  const confirmSwitch = () => {
    if (!confirmModel) return;
    setSwitched({ to: confirmModel, from: model?.id ?? tab.model ?? "" });
    setConfirmModel(null);
    onSetModel(confirmModel);
  };
  const undoSwitch = () => {
    if (switched?.from) onSetModel(switched.from);
    setSwitched(null);
  };
  // A model set from elsewhere ends the offer to undo this one.
  useEffect(() => {
    setSwitched((was) => (was && tab.model !== was.from ? null : was));
  }, [tab.model]);
  useEffect(() => {
    setConfirmModel(null);
    setSwitched(null);
  }, [tab.id]);
  const modelRowValue = noModels ? (noModelsFound ? NONE_FOUND : "Loading…") : modelName;

  // Review comments added from a diff wait in the draft (PRO-392): said above the box until they are sent or removed.
  const reviews = pendingReviews(tab.id, draft);
  const reviewsReady = reviews.length;

  return (
    // A column that may shrink (`min-h-0`) when the chat is too short for it: the microphone row gives up its height and scrolls.
    <div ref={containerRef} className="@container mx-auto flex min-h-0 w-full max-w-[var(--conversation-max-width,780px)] flex-col justify-end px-6 pb-4 pt-2 max-[900px]:px-4" data-tab-composer={tab.id}>
      {disabledReason && (
        <div className="mb-2 flex items-start gap-2 rounded-md px-3 py-2 text-body text-warning bg-warning/8">
          <span className="min-w-0 flex-1">{disabledReason}</span>
          {onStopFirst && <Button size="xs" variant="outline" className="shrink-0" onClick={onStopFirst}>Stop session</Button>}
          {onDismissDisabledReason && (
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={onDismissDisabledReason}
              className="-mr-1 -mt-0.5 shrink-0 rounded p-0.5 text-warning/75 transition-colors hover:bg-warning/15 hover:text-warning focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-warning/50"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}
      {mentionRefused && people && <MentionRefusal refused={mentionRefused} onShare={people.share} onDismiss={() => setMentionRefused(null)} />}
      <DictationStatus dictation={dictation} />
      <VoiceModeTray session={voiceMode} />
      {reviewsReady > 0 && (
        <ReviewChips
          key={tab.id}
          reviews={reviews}
          onShow={({ from, to }) => {
            const el = ref.current;
            if (!el) return;
            el.focus({ preventScroll: true });
            el.setSelectionRange(from, to);
            setCaret(to);
            // The rich editor scrolls to its selection by itself; a plain text box does not.
            if (el instanceof HTMLTextAreaElement && el.value.length) el.scrollTop = (el.scrollHeight * from) / el.value.length;
          }}
          onRemove={(review) => {
            removeReviewFromChat(tab.id, review);
            ref.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {reviewReceiptError && <div role="alert" className="mb-2 text-body text-warning">Message accepted, but review comments could not be marked Sent: {reviewReceiptError.message} <button type="button" onClick={() => void reviewReceiptError.retry().then(() => setReviewReceiptError(null), (error) => setReviewReceiptError({ ...reviewReceiptError, message: String(error) }))}>Retry marking Sent</button></div>}
      {confirmModel && <ModelSwitchConfirm model={labelOf(confirmModel)} onCancel={() => setConfirmModel(null)} onConfirm={confirmSwitch} />}
      <FastModeNoticeBar
        notice={tab.fastModeNotice}
        effective={tab.fastMode}
        requested={tab.requestedFastMode}
        onDismiss={onDismissFastModeNotice}
      />
      {sidekickSettings.enabled && sidekickDelegations.length > 0 && (
        <div
          data-testid="composer-sidekick-delegations"
          className="mb-2 space-y-1.5"
        >
          {sidekickDelegations.map((delegation, index) => {
            const label =
              delegation.sidekickRouteProvider === "ollama" ||
              delegation.sidekickHarness.trim().toLowerCase() === "ollama"
                ? "Local Ollama"
                : prettyModelId(delegation.sidekickModel);
            return (
              <SidekickDelegationStrip
                key={`${delegation.tabId}-${delegation.turnNumber}-${index}`}
                sidekickLabel={label}
                summary={delegation.summaryHeadline}
                estimatedLeadTokensSaved={delegation.compacted.estimatedLeadTokensSaved}
                rawTokens={delegation.rawTokens}
                summaryTokens={delegation.summaryTokens}
                durationMs={delegation.durationMs}
                readOnlyEnforced={delegation.readOnlyEnforced}
                findings={delegation.findings}
                distilledText={delegation.compacted.summary}
                onDismiss={() =>
                  setSidekickDelegations((prev) => prev.filter((_, idx) => idx !== index))
                }
              />
            );
          })}
        </div>
      )}
      {onAskSideQuestion && sideQuestionOpen && (
        <SideQuestionDrawer
          sessionId={tab.id}
          open={sideQuestionOpen}
          onClose={() => {
            onCancelSideQuestion?.();
            setSideQuestionOpen(false);
            requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
          }}
          turns={turns}
          onAsk={onAskSideQuestion}
          onCancel={onCancelSideQuestion}
          mainTurnBusy={busy}
          onInsertIntoDraft={(answer) => {
            onDraftChange(formatSideAnswerForDraft(answer, draft));
            requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
          }}
        />
      )}
      <div
        className={cn(
          "relative rounded-composer border border-hairline-strong bg-composer px-3 pt-3 pb-2.5 shadow-(--shadow-composer) transition-[border-color,box-shadow] focus-within:border-foreground/20",
          isPlanMode && "border-info/45 bg-[color-mix(in_oklab,var(--color-composer)_96%,var(--color-info)_4%)] focus-within:border-info/60",
          (goalMissing || currentSwarmProblem) && "border-destructive/70 focus-within:border-destructive/70",
          attach.dragging && "border-accent/60 ring-2 ring-inset ring-accent/35",
        )}
        // What stays in the corner of the window (the clean-up indicator) keeps off this box.
        data-composer-box
        data-plan-mode={isPlanMode ? "true" : undefined}
        {...attach.dropZoneProps}
        onPaste={handleBoxPaste}
      >
        {isPlanMode && canPlanMode && (
          <div
            data-testid="composer-plan-mode-banner"
            className="mb-2 flex items-center justify-between gap-2 text-body text-info"
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              <Eye aria-hidden className="size-3.5 shrink-0 text-info" />
              <span className="truncate">Plan mode · Read-only — no edits or commands</span>
            </span>
            <button
              type="button"
              data-testid="composer-exit-plan-mode"
              disabled={!canExitPlanMode}
              title={modeLock ?? undefined}
              onClick={exitPlanMode}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-info/10 px-2 py-0.5 text-support font-medium text-info transition-colors outline-none hover:bg-info/18 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
            >
              <span>Exit plan mode</span>
              {planShortcutHint && <span className="font-mono text-support text-info/75">{planShortcutHint}</span>}
            </button>
          </div>
        )}
        {pickerOpen && (
          <PickerMenu
            items={items}
            highlighted={highlighted}
            onPick={complete}
            onHover={setHighlighted}
            title={token?.kind === "slash" ? "Commands" : token?.kind === "snippet" ? "Snippets" : terminalMenuExpanded ? "Attach what a shell printed" : "Files"}
            empty={token?.kind === "slash" ? "No matching command" : token?.kind === "snippet" ? `No snippets match ;${token.query}` : terminalMenuExpanded ? "No terminal output in this session yet" : mentioning ? "No matching person or file" : "No matching file"}
            note={token?.kind === "slash" ? (commandList?.note ?? null) : null}
            highlight={token?.kind === "slash" || token?.kind === "snippet" ? token.query : undefined}
            emptyContent={terminalMenuExpanded && items.length === 0 ? (
              <div className="space-y-2 px-2 py-2 text-support text-muted-foreground" data-testid="terminal-output-empty">
                <div>No terminal output in this session yet.</div>
                <div className="flex items-center gap-1.5">
                  {mentionExtras?.onNewTerminal && (
                    <Button size="xs" variant="outline" onMouseDown={(e) => { e.preventDefault(); setTerminalMenuExpanded(false); mentionExtras.onNewTerminal?.(); }}>
                      New terminal
                    </Button>
                  )}
                  <Button size="xs" variant="ghost" onMouseDown={(e) => { e.preventDefault(); setTerminalMenuExpanded(false); }}>
                    Back
                  </Button>
                </div>
              </div>
            ) : null}
            footer={token?.kind === "mention" && mentioning && !terminalMenuExpanded ? <>
              <span>{fileSource ? "People first, then files" : "People"}</span>
              <span>A person you mention starts following this workspace</span>
            </> : null}
          />
        )}
        {prMention.menu}
        <DropHint dragging={attach.dragging} mentionFiles={!attach.imagesOnly} />
        {mentionExtras && tab.addedDirs && tab.addedDirs.length > 0 && (
          <LinkedDirsBar dirs={tab.addedDirs} disabled={disabled} onRemove={mentionExtras.onRemoveDirectory} />
        )}
        {!busy && !draft && handoffs && handoffs.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5 px-1" aria-label="Next steps">
            {handoffs.map((h) => (
              <button
                key={h.label}
                type="button"
                onClick={() => {
                  if ("run" in h) return h.run();
                  onDraftChange(h.prompt);
                  requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
                }}
                className="rounded-sm bg-veil-raised px-2.5 py-0.5 text-body text-muted-foreground transition-colors hover:bg-veil-strong hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                {h.label}
              </button>
            ))}
          </div>
        )}
        <AttachmentChips attach={attach} />
        {pasteChips.length > 0 && (
          <div className="mb-1.5 space-y-1.5 px-1" data-testid="paste-chips-bar" aria-label="Pasted snippets">
            <div className="flex flex-wrap items-center gap-1.5">
              {pasteChips.map((chip) => {
                const isPreviewOpen = expandedPasteId === chip.id;
                return (
                  <span
                    key={chip.id}
                    data-testid={`paste-chip-${chip.id}`}
                    className="inline-flex max-w-full items-center gap-1 rounded-control bg-veil-strong px-2 py-0.5 text-body text-foreground transition-colors"
                  >
                    <FileText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <button
                      type="button"
                      onClick={() => setExpandedPasteId(isPreviewOpen ? null : chip.id)}
                      aria-expanded={isPreviewOpen}
                      data-testid={`paste-chip-preview-toggle-${chip.id}`}
                      title="Toggle snippet preview"
                      className="max-w-[220px] truncate text-left font-mono text-support hover:underline outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 rounded"
                    >
                      {chip.label}
                    </button>
                    <button
                      type="button"
                      aria-label={`Expand ${chip.label} into draft`}
                      title="Expand into draft"
                      data-testid={`paste-chip-expand-${chip.id}`}
                      onClick={() => {
                        const expanded = expandPasteChipToDraft(draft, pasteChips, chip.id);
                        onDraftChange(expanded.draft);
                        setPasteChips(expanded.chips);
                        if (expandedPasteId === chip.id) setExpandedPasteId(null);
                        requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
                      }}
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                    >
                      <Maximize2 className="size-2.5" aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${chip.label}`}
                      title="Remove pasted snippet"
                      data-testid={`paste-chip-remove-${chip.id}`}
                      onClick={() => {
                        const removed = removePasteChip(draft, pasteChips, chip.id);
                        if (removed.draft !== draft) onDraftChange(removed.draft);
                        setPasteChips(removed.chips);
                        if (expandedPasteId === chip.id) setExpandedPasteId(null);
                      }}
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                    >
                      <X className="size-2.5" aria-hidden />
                    </button>
                  </span>
                );
              })}
            </div>
            {expandedPasteId && pasteChips.some((chip) => chip.id === expandedPasteId) && (
              <pre
                data-testid="paste-chip-preview"
                className="tx-quiet max-h-32 overflow-auto scrollbar-thin rounded-control p-2 font-mono text-support text-muted-foreground whitespace-pre-wrap break-words"
              >
                {pasteChips.find((chip) => chip.id === expandedPasteId)?.preview}
              </pre>
            )}
          </div>
        )}
        {sessionStashes.length > 0 && !draft && pasteChips.length === 0 && !disabled && (
          <div
            data-testid="stashed-draft-banner"
            className="mb-1.5 flex items-center gap-1.5 px-1 text-support text-muted-foreground"
          >
            <ArchiveRestore aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate">
              {sessionStashes.length} stashed {sessionStashes.length === 1 ? "draft" : "drafts"}: {sessionStashes[0].label}
            </span>
            <button
              type="button"
              data-testid="stashed-draft-restore"
              onClick={restoreLatestStash}
              className="shrink-0 rounded px-1 font-medium text-foreground underline-offset-2 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            >
              Restore
            </button>
          </div>
        )}
        {linkedDirs && linkedDirs.length > 0 && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1" data-testid="linked-dir-chips" aria-label="Linked folders">
            {linkedDirs.map((dir) => (
              <span
                key={dir}
                title={dir}
                data-testid="linked-dir-chip"
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-info/15 px-2 py-0.5 text-body text-info"
              >
                <FolderOpen aria-hidden className="size-3 shrink-0" />
                <span className="truncate font-mono">Linked {dir}</span>
                {onRemoveLinkedDir && (
                  <button
                    type="button"
                    aria-label={`Remove linked folder ${dir}`}
                    onClick={() => onRemoveLinkedDir(dir)}
                    className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-info/20 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <X className="size-2.5" aria-hidden />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        <MentionChips
          people={draftMentions}
          onRemove={(person: MentionPerson) => {
            onDraftChange(withoutMention(draft, person, peopleList));
            setMentionRefused(null);
            requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
          }}
        />
        {attach.notice && (
          <div className="mb-1 px-1.5 text-body text-warning" role="status" data-testid="attach-notice">
            {attach.notice}
          </div>
        )}
        {(stashRefused || pastesUnwritten) && (
          <div className="mb-1 px-1.5 text-body text-warning" role="status" data-testid="composer-draft-unkept">
            {stashRefused ?? "The pasted text can't be kept after TerminalX closes: its storage is full."}
          </div>
        )}
        {oversizedText !== null && (
          <div
            className="mb-1 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-body text-pill-waiting-fg bg-pill-waiting-bg"
            role="alert"
            data-testid="composer-oversized-notice"
          >
            <span className="min-w-0">
              This message is too long for a cloud VM (48 KB limit).
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {!attach.imagesOnly && (
                <button
                  type="button"
                  onClick={() => {
                    const content = oversizedText;
                    setOversizedText(null);
                    onDraftChange("");
                    setPasteChips([]);
                    void attach.addInputs([
                      { name: "message.txt", mediaType: "text/plain", data: encodeUtf8Base64(content) },
                    ]);
                    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
                  }}
                  className="font-medium underline underline-offset-2 outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Attach as file
                </button>
              )}
              <button
                type="button"
                onClick={() => setOversizedText(null)}
                className="text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                aria-label="Dismiss long message notice"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {useRichEditor ? (
          <RichComposerEditor
            ref={ref}
            value={draft}
            onChange={(next, pos) => {
              onDraftChange(next);
              setCaret(pos);
              setDismissedToken(null);
              if (mentionRefused) setMentionRefused(null);
              if (oversizedText !== null) setOversizedText(null);
              if (emptyGoal && !isEmptyGoal(next)) setEmptyGoal(false);
              if (swarmError && !swarmCommandProblem(next, !!sendable.length)) setSwarmError(null);
            }}
            onSelectCaret={setCaret}
            onKeyDown={onKeyDown}
            onPaste={handleBoxPaste}
            placeholder={placeholder}
            disabled={disabled}
            ariaInvalid={(goalMissing || !!currentSwarmProblem) || undefined}
            ariaDescribedBy={goalMissing ? `${tab.id}-goal-missing` : currentSwarmProblem ? `${tab.id}-swarm-problem` : undefined}
            spellCheck={textProps.spellCheck}
            autoCorrect={textProps.autoCorrect}
            autoCapitalize={textProps.autoCapitalize}
            commandNames={commandNames}
            commandSourceOf={(name) => chipSources.get(name) ?? chipSources.get(name.toLowerCase())}
            skillNames={skillNames}
            linkedDirs={linkedDirs ?? tab.addedDirs}
            threadLabels={threadLabels}
            pasteChips={pasteChips}
          />
        ) : (
          <div className="relative min-w-0">
          {commandChip.overlay}
          <textarea
            ref={ref}
            data-composer
            aria-label="Message"
            {...textProps}
            value={draft}
            onChange={(e) => {
              onDraftChange(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setDismissedToken(null);
              if (mentionRefused) setMentionRefused(null);
              if (oversizedText !== null) setOversizedText(null);
              if (emptyGoal && !isEmptyGoal(e.target.value)) setEmptyGoal(false);
              if (swarmError && !swarmCommandProblem(e.target.value, !!sendable.length)) setSwarmError(null);
            }}
            onSelect={(e) => {
              const target = e.target as HTMLTextAreaElement;
              const start = target.selectionStart ?? 0;
              const end = target.selectionEnd ?? start;
              setCaret(start);
              lastSelectionRef.current = end > start ? { start, end, text: target.value.slice(start, end) } : null;
              commandChip.onSelect(e);
            }}
            onScroll={commandChip.onScroll}
            onKeyDown={onKeyDown}
            disabled={disabled}
            aria-invalid={(goalMissing || !!currentSwarmProblem) || undefined}
            aria-describedby={goalMissing ? `${tab.id}-goal-missing` : currentSwarmProblem ? `${tab.id}-swarm-problem` : undefined}
            rows={1}
            placeholder={placeholder}
            style={commandChip.textStyle}
            className="block max-h-60 w-full resize-none overflow-y-hidden scrollbar-visible bg-transparent px-1.5 py-1 text-body leading-relaxed outline-none placeholder:text-faint"
          />
          </div>
        )}
        {/* Clean active chat composer toolbar: +, Model selector, and Bypass toggle on the left; Mic and circular → Send/Stop on the right. */}
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1" data-composer-toolbar>
          {/* A hidden mount keeps the file input reachable from the + menu and shortcuts. */}
          <AttachButton attach={attach} disabled={disabled} hideButton />
          <ComposerOptionsMenu
            disabled={disabled}
            narrow={isNarrow}
            onLinkIssue={onLinkIssue}
            onContinueOnDevice={onContinueOnDevice}
            canPlanMode={canPlanMode}
            planModeActive={pickedMode === "plan"}
            planModeLocked={modeLock}
            onTogglePlanMode={() => (isPlanMode ? exitPlanMode() : chooseMode(tab.harness, "plan", onSetMode))}
            swarmActive={swarmDraftActive}
            swarmSummary={
              swarmDraftActive
                ? `${effectiveSwarm.workers ? `${effectiveSwarm.workers}w` : "Auto"} · ${effectiveSwarm.workspaceMode === "branch" ? "branch" : effectiveSwarm.workspaceMode === "share" ? "same" : "coord"}`
                : undefined
            }
            onToggleSwarm={swarmAllowed ? toggleSwarmDraft : undefined}
            hasSnippets={snippets.length > 0}
            snippetsShortcut={snippetsShortcutHint}
            onOpenSnippets={() => setSnippetsOpen(true)}
            onCreateSnippet={() => setCreatingSnippet(true)}
            onSearchHistory={() => setHistoryOpen(true)}
            historySearchShortcut={joinKeycaps(keysOf("composer.historySearch")) || undefined}
            autocorrect={autocorrectOn}
            onToggleAutocorrect={() => setPrefs({ autocorrect: !getPrefs().autocorrect })}
            onSlashCommand={startSlash}
            onMentionFile={fileSource || mentioning ? startMention : undefined}
            mentionLabel={mentioning ? "Mention a person or file" : "Mention a file"}
            onAttachFiles={() => void attach.chooseFiles()}
            onOpenAiEditor={showAiEditor ? () => setAiEditorOpenWithSelection(true) : undefined}
            aiEditorDisabled={disabled || !aiEditor || dictation.dictating || reviewsReady > 0 || !draft.trim()}
            aiEditorShortcut={joinKeycaps(keysOf("composer.aiEditor")) || undefined}
            aiEditorReason={!aiEditor ? aiEditorUnavailable : dictation.dictating ? "Finish dictating first" : reviewsReady > 0 ? "Send or remove the review comments first" : !draft.trim() ? "Type something to edit" : null}
            onToggleDictate={dictation.available !== false ? dictation.toggle : undefined}
            dictating={dictation.dictating}
            onStashDraft={draft.trim() || pasteChips.length > 0 ? stashCurrentDraft : undefined}
            canStashDraft={Boolean(draft.trim() || pasteChips.length > 0)}
            stashedCount={sessionStashes.length}
            onRestoreStash={restoreLatestStash}
            onToggleSideQuestion={onAskSideQuestion ? toggleSideQuestion : undefined}
            sideQuestionOpen={sideQuestionOpen}
            sideQuestionShortcut={sideQuestionShortcutHint}
            onToggleVoiceMode={!disabled ? voiceMode.toggleOpen : undefined}
            voiceModeActive={voiceMode.state.enabled}
            voiceBarOpen={voiceMode.open}
            microphoneControl={dictation.available === true ? <TranscriptionInputPicker compact /> : undefined}
            mcpStatus={mcpStatus}
            contextControl={
              contextQuotaIndicator !== "off" ? (
                <ContextPopover
                  tab={tab}
                  used={contextUsed}
                  max={contextMax}
                  reportedModel={reportedModel}
                  local={modelsAreLocal && !remote}
                  turns={turns}
                  compacting={compacting}
                  compactDisabled={disabled || !!heldReason || busy || sending}
                  onCompact={() => onSend("/compact", [])}
                />
              ) : undefined
            }
            turnTrackControl={
              showTurnTrackPill && !showTurnTrackInline ? (
                <TurnTrackPill
                  value={activeTurnTrack}
                  onChange={setTurnTrack}
                  canSteer={effectiveCanSteer}
                  steerDisabledReason={steerDisabledReason}
                  queuedCount={queuedCount}
                  disabled={disabled || sending}
                />
              ) : undefined
            }
            extraControl={beforeSend}
            autoPrControl={autoPr?.(false, "menu")}
          />

          <DropdownMenu {...modelMenu.root}>
            <DropdownMenuTrigger asChild {...modelMenu.trigger}>
              {/* In a narrow composer the label truncates inside the button; its icon and chevron stay (`min-w-12`). It grows to its whole name before the empty space beside it does. */}
              <Button variant="ghost" size="sm" className="h-8 min-w-12 max-w-max flex-[100_1_3rem] gap-1.5 overflow-hidden px-2 text-muted-foreground" disabled={!!modelLock} title={modelLock ?? modelTitle} aria-label={modelLock ? `Model: ${modelLock}` : undefined} data-testid="model-picker">
                <AgentMark id={tab.harness} className="size-3.5 shrink-0" decorative brand />
                <span className="min-w-0 truncate text-foreground/90">{modelName}</span>
                {/* The effort is a setting of its own, a step quieter than the model. */}
                {effortName ? <span className="min-w-0 truncate text-muted-foreground">{effortName}</span> : null}
                {tab.harness === "claude" && <FastModeChip effective={tab.fastMode} requested={tab.requestedFastMode} />}
                <ChevronDown className="-ml-0.5 size-3 shrink-0 text-faint" />
              </Button>
            </DropdownMenuTrigger>
            <ComposerModelMenuContent>
              <AgentModelMenu
                context="running"
                current={{
                  provider: tab.harness,
                  model: model?.id ?? tab.model,
                  effort: tab.effort ?? null,
                  fast: tab.fastMode === true,
                }}
                agents={menuAgents}
                models={noModels ? [] : models}
                listedModelIds={listedModelIds}
                allChoices={unifiedModelChoices}
                pickableProviders={pickableProviders}
                efforts={model ? efforts : []}
                defaultEffort={model?.defaultEffort ?? null}
                requestedModel={tab.requestedModel}
                requestedEffort={tab.requestedEffort}
                requestedFast={tab.requestedFastMode}
                reportedRuns={runs}
                modelRowValue={modelRowValue}
                modelRowError={noModelsFound}
                fastSupported={!!onSetFastMode && supportsFastMode(tab.harness, model?.id ?? tab.model)}
                searchHint={modelSearchHint}
                cycleEffortHint={cycleEffortHint}
                disabled={!!modelLock}
                emptyModelsSlot={
                  noModels ? (
                    <ModelPickerEmpty
                      agent={agentName(tab.harness)}
                      signIn={SIGN_INS[tab.harness]}
                      other={agentHandoff?.run ? agentHandoff.name : undefined}
                      loading={!modelsLoaded}
                      retrying={retryingModels}
                      onRetry={retryModels}
                      onOpenSettings={requestAgentSettings}
                    />
                  ) : undefined
                }
                query={modelQuery}
                onQueryChange={setModelQuery}
                searchInputRef={modelSearchRef}
                onPickAgent={() => {}}
                onPickModel={pickModel}
                onPickEffort={(v) => onSetEffort(v)}
                onToggleFast={onSetFastMode}
                onSwitch={handleSwitchModel}
                onClose={() => modelMenu.root.onOpenChange(false)}
                workspaceConnecting={workspaceConnecting}
                workspaceError={workspaceError}
                onRetryWorkspace={onRetryWorkspaceModels ?? retryModels}
              />
              {!modelQuery.trim() && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid="composer-sidekick-loadout-item"
                    disabled={!!modelLock}
                    onSelect={() => {
                      modelMenu.root.onOpenChange(false);
                      setSidekickLoadoutOpen(true);
                    }}
                    className="gap-2 text-body"
                  >
                    <GitFork
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0",
                        sidekickSettings.enabled ? "text-thinking" : "text-muted-foreground",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">Cheaper model for the legwork</span>
                    <span className="ml-auto shrink-0 text-support text-faint">
                      {sidekickSettings.enabled ? activeSidekickLabel : "Off"}
                    </span>
                  </DropdownMenuItem>
                </>
              )}
            </ComposerModelMenuContent>
          </DropdownMenu>

          {onSwitchRunLocation && (
            <RunLocationPicker
              harness={tab.harness}
              disabled={disabled || busy}
              lockReason={runLocationLock ?? settingsLockedReason}
              onChange={onSwitchRunLocation}
            />
          )}

          {(sidekickSettings.enabled || sidekickLoadoutOpen) && (
            <Popover.Root open={sidekickLoadoutOpen} onOpenChange={setSidekickLoadoutOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  disabled={!!modelLock}
                  data-testid="composer-sidekick-trigger"
                  aria-label={`Cheaper model for the legwork: ${sidekickSettings.enabled ? `${modelName} with ${activeSidekickLabel}` : "off"}`}
                  title={
                    sidekickSettings.enabled
                      ? `${modelName} edits. ${activeSidekickLabel} searches, reads logs and runs tests${effectiveSidekickRules.readOnlySidekick ? ", and changes nothing" : ""}.`
                      : "Use a cheaper model for the legwork"
                  }
                  className={cn(
                    "inline-flex h-7 max-w-44 shrink-0 items-center gap-1 rounded-md border px-2 text-support font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                    sidekickSettings.enabled
                      ? "border-card-edge bg-veil-raised text-foreground hover:bg-veil-strong"
                      : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                >
                  <GitFork aria-hidden className={cn("size-3 shrink-0", sidekickSettings.enabled ? "text-thinking" : "text-muted-foreground")} />
                  <span className="min-w-0 truncate">
                    {sidekickSettings.enabled ? `+ ${activeSidekickLabel}` : "Helper model"}
                  </span>
                  {sidekickSettings.enabled && effectiveSidekickRules.readOnlySidekick && (
                    <Lock
                      aria-hidden
                      data-testid="composer-sidekick-lock-icon"
                      className="size-2.5 shrink-0 text-success"
                    />
                  )}
                  {sidekickLoadoutOpen ? (
                    <ChevronUp aria-hidden className="size-3 shrink-0 text-faint" />
                  ) : (
                    <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
                  )}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="top"
                  align="start"
                  sideOffset={8}
                  collisionPadding={12}
                  sticky="always"
                  data-testid="composer-sidekick-popover"
                  className="z-(--z-menu) w-[min(24rem,calc(100vw-1.5rem))] outline-none"
                >
                  <LeadSidekickLoadoutCard
                    leadModelLabel={modelName}
                    initialSettings={sidekickSettings}
                    onSettingsChange={setSidekickSettingsState}
                    onClose={() => setSidekickLoadoutOpen(false)}
                  />
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          )}

          {autoPr?.(isNarrow || (containerWidth > 0 && containerWidth < (showTurnTrackInline ? 720 : 560)), "bar")}

          {/* While a turn runs, what a message sent now does (queue, steer or interrupt) is in view too when it fits. */}
          {showTurnTrackInline && (
            <TurnTrackChip
              value={activeTurnTrack}
              onChange={setTurnTrack}
              canSteer={effectiveCanSteer}
              steerDisabledReason={steerDisabledReason}
              queuedCount={queuedCount}
              disabled={disabled || sending}
            />
          )}

          <div aria-hidden className="min-w-0 flex-1" />
          <div className="flex shrink-0 items-center gap-1">
            {contextQuotaIndicator === "inline" && !isNarrow && (
              <ContextPopover
                tab={tab}
                used={contextUsed}
                max={contextMax}
                reportedModel={reportedModel}
                local={modelsAreLocal && !remote}
                turns={turns}
                compacting={compacting}
                compactDisabled={disabled || !!heldReason || busy || sending}
                onCompact={() => onSend("/compact", [])}
                showQuota
              />
            )}
            {!inVendorCloud && (
              <ComposerPermissionMenu
                picked={pickedMode ?? null}
                reported={tab.permissionMode}
                label={permissionLabel}
                requested={tab.requestedPermissionMode ?? null}
                lockReason={modeLock}
                disabled={disabled}
                heading="What it may do without asking"
                settingsMode={getPrefs().lastMode}
                bypassHint={bypassHint}
                planShortcut={planShortcut}
                onOpenChange={setModeMenuOpen}
                onChoose={(mode) => chooseMode(tab.harness, mode, onSetMode)}
              />
            )}
            {showAiEditor && (
              <ComposerAiEditor
                draft={draft}
                selection={aiEditorSelection}
                backend={aiEditor}
                open={aiEditorOpen}
                onOpenChange={setAiEditorOpenWithSelection}
                // Opened from the + menu and by its shortcut; the bar keeps to what every message needs.
                hideTrigger
                disabled={disabled || !aiEditor || dictation.dictating || reviewsReady > 0 || !draft.trim()}
                reason={!aiEditor ? aiEditorUnavailable : dictation.dictating ? "Finish dictating first" : reviewsReady > 0 ? "Send or remove the review comments first" : !draft.trim() ? "Type something to edit" : null}
                canSend={!disabled && !heldReason && !sending && !checkingMentions && !prMention.attaching}
                onApply={(text, range) => {
                  const before = draft;
                  setAiEditorOpenWithSelection(false);
                  const nativeUndo = applyAiEditToComposer(text, range);
                  setAiApplied({ before, after: text, label: "AI editor changed your draft.", nativeUndo });
                  requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
                }}
                onApplyAndSend={(text) => {
                  setAiEditorOpenWithSelection(false);
                  setAiApplied(null);
                  setDictationFixOffer(false);
                  void send(false, text);
                }}
              />
            )}
            {/* In narrow composers (< 460px), Dictate folds into the + menu unless actively dictating so the toolbar never overflows. */}
            {(!isNarrow || dictation.dictating) && <MicButton dictation={dictation} disabled={disabled} />}
            {/* One button: Stop while the agent works and nothing is typed, Send (a queued message while it works) once something is. Stop's shortcut works either way. */}
            {/* What is on its way is drawn in the chat, as sending (#727); the button waits for it. */}
            {!sending && busy && canStop && !draft.trim() && !sendable.length && !pasteChips.length ? (
              <WithTooltip label={stopMode === "force" ? "Stop session" : "Stop"} keys={keysOf(stopMode === "interrupt" ? "session.interrupt" : "session.stop")}>
                <Button
                  size="icon-sm"
                  className={cn(CORNER, "size-8")}
                  variant={stopMode === "force" ? "destructive" : "secondary"}
                  aria-label={stopMode === "force" ? "Stop session" : "Stop"}
                  onClick={onStop}
                >
                  <Square className="size-3 fill-current" />
                </Button>
              </WithTooltip>
            ) : (
              <SetupCheckCoach tabId={tab.id}>
                <WithTooltip label={sending ? "Sending…" : (heldReason ?? sendHint)} keys={keysOf("composer.send")}>
                  <Button
                    size="icon-sm"
                    className={cn(CORNER, "size-8")}
                    variant={draft.trim() || sendable.length || pasteChips.length ? "accent" : "secondary"}
                    aria-label={sending ? "Sending" : "Send"}
                    aria-busy={sending}
                    disabled={disabled || !!heldReason || sending || checkingMentions || prMention.attaching || (!draft.trim() && !sendable.length && !pasteChips.length)}
                    onClick={() => void send()}
                  >
                    <ArrowUp className="size-4" />
                  </Button>
                </WithTooltip>
              </SetupCheckCoach>
            )}
          </div>
        </div>
      </div>
      {goalMissing ? (
        <div id={`${tab.id}-goal-missing`} role="alert" className="flex items-center gap-1.5 px-1 pt-1.5 text-body text-destructive" data-testid="goal-missing">
          <CircleAlert aria-hidden className="size-3 shrink-0" />
          Type a goal after /goal, like “/goal ship saved views with tests”
        </div>
      ) : currentSwarmProblem ? (
        <div id={`${tab.id}-swarm-problem`} role="alert" className="flex items-center gap-1.5 px-1 pt-1.5 text-body text-destructive" data-testid="swarm-problem">
          <CircleAlert aria-hidden className="size-3 shrink-0" />
          {currentSwarmProblem === "invalid_workers"
            ? `The number of agents must be an integer between 1 and ${MAX_SWARM_WORKERS}.`
            : "Type a goal after /swarm, like “/swarm build feature X --workers 3”"}
        </div>
      ) : null}
      {creatingSnippet && (
        <SnippetEditorDialog
          initialPrompt={draft.trim() ? draft : ""}
          onUseInChat={(body) => {
            setCreatingSnippet(false);
            insertSnippet({ id: "draft", name: "snippet", keyword: "snippet", body });
          }}
          onSaved={() => setCreatingSnippet(false)}
          onClose={() => setCreatingSnippet(false)}
        />
      )}
      {snippetsOpen && (
        <SnippetPickerDialog
          lastPrompt={history[history.length - 1] ?? null}
          onClose={() => setSnippetsOpen(false)}
          onInsert={(snippet) => {
            setSnippetsOpen(false);
            insertSnippet(snippet);
          }}
        />
      )}
      {filling && (
        <SnippetVariablesDialog
          text={filling.text}
          onClose={() => setFilling(null)}
          onInsert={(text) => {
            const before = draft.slice(0, filling.start);
            setFilling(null);
            placeInDraft(before + text + draft.slice(filling.end), before.length + text.length);
          }}
        />
      )}
      {historyOpen && (
        <ComposerHistorySearch
          history={history}
          onClose={() => setHistoryOpen(false)}
          onPick={(text) => {
            setHistoryOpen(false);
            setAiApplied(draft ? { before: draft, after: text, label: "Replaced your draft with an earlier message." } : null);
            setDismissedToken(tokenAtCaret(text, text.length) ? `${tokenAtCaret(text, text.length)!.kind}:${tokenAtCaret(text, text.length)!.start}` : null);
            placeInDraft(text, text.length);
          }}
        />
      )}
      {dictationFixOffer && draft.trim() && showAiEditor && aiEditor && !aiEditorOpen && (!aiApplied || aiApplied.after !== draft) && (
        <div role="status" className="flex items-center gap-1.5 px-2 pt-1.5 text-support text-muted-foreground" data-testid="dictation-fix-offer">
          <span>Dictated text added.</span>
          <button
            type="button"
            className="rounded px-0.5 underline underline-offset-2 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            onClick={() => setAiEditorOpenWithSelection(true)}
          >
            Fix with AI editor
          </button>
          <button
            type="button"
            aria-label="Dismiss dictation fix offer"
            className="ml-1 rounded px-1 text-faint hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            onClick={() => setDictationFixOffer(false)}
          >
            ×
          </button>
        </div>
      )}
      {aiApplied && aiApplied.after === draft && (
        <div role="status" className="flex items-center gap-1.5 px-2 pt-1.5 text-support text-muted-foreground" data-testid="ai-editor-applied">
          {aiApplied.label}
          <button
            type="button"
            className="rounded px-0.5 underline underline-offset-2 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            onClick={() => {
              onDraftChange(aiApplied.before);
              setAiApplied(null);
              requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
            }}
          >
            Undo
          </button>
        </div>
      )}
      {switched && tab.requestedModel === switched.to && <ModelSwitchNotice model={labelOf(switched.to)} onUndo={undoSwitch} />}
      {setupRunning && <div className="mt-1.5 px-2 text-support text-muted-foreground" role="status">Setup running</div>}
      {pendingNote && (
        <div className="mt-1.5 px-2 text-support text-muted-foreground" role="status" data-testid="composer-settings-pending">
          {pendingNote}
        </div>
      )}
      {settingsNote && (
        <div className={cn("mt-1.5 px-2 text-body", settingsNoteWarning ? "text-warning" : "text-muted-foreground")} role="status" data-testid="composer-settings-note">
          {settingsNote}
        </div>
      )}
    </div>
  );
}

const NO_TURNS: readonly Turn[] = [];


const isEmptyGoal = (draft: string) => goalCommand(draft) === "";
