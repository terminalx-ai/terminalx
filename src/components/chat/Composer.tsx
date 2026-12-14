import { localCommands } from "@/lib/localCommands";
import { onDraftInjected } from "@/lib/drafts";
import { captureReviewSend, markReviewsSent, pendingReviewCount, restoreReviewSend } from "@/lib/reviewComments";
import { SetupCheckCoach } from "@/components/cloudSetup/SetupCheckCoach";
import { dismissSetupCheckCoach } from "@/lib/setupCheckDraft";
import { ContextPopover } from "./UsagePopovers";
import type { Turn } from "@/lib/transcript";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getPrefs, setPrefs, subscribePrefs } from "@/lib/prefs";
import { ArchiveRestore, ArrowRight, Bookmark, Check, ChevronDown, ChevronRight, CircleAlert, Eye, FileText, FolderOpen, Maximize2, MessageSquare, Square, Star, X } from "@/icons";
import { showError } from "@/lib/errorToasts";
import { goalCommand, goalCommandProblem } from "@/lib/goalCommand";
import {
  buildSwarmCoordinatorPrompt,
  deriveSwarmTitle,
  MAX_SWARM_WORKERS,
  notifySwarmLaunched,
  parseSwarmCommand,
  swarmCommandProblem,
} from "@/lib/swarmCommand";
import { createSwarm, type SwarmSnapshot } from "@/lib/swarmClient";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { useRowMenu } from "@/components/ui/useRowMenu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { AgentMark } from "@/components/AgentMark";
import { getSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import { useDictationContext } from "@/lib/dictationContext";
import { usePromptTextProps } from "@/lib/autocorrect";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { matchesShortcut, joinKeycaps } from "@/lib/shortcuts";
import { EFFORT_LABEL, PERMISSION_MODES, aliasRuns, effortChoices, modeLabel, modelForTab, modelGroups, modelNote, pendingSettingsNote, pickerMode, prettyModelId, requestAgentSettings, runningModelName, useModels } from "@/lib/models";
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
import { getActivePluginSlashCommands, useMarketplacePlugins } from "@/lib/marketplacePlugins";
import { ALL_PLUGIN_COMMAND_NAMES } from "@/lib/pluginCatalog";
import { buildMentionPickerItems, formatPathMention, formatSubagentMention, parseMentionItem } from "./mentionSources";
import { LinkedDirsBar } from "./LinkedDirsBar";
import { FastModeChip, FastModeMenuRow, FastModeNoticeBar, supportsFastMode } from "./FastModeControls";
import { FavouriteModelsMenu } from "./FavouriteModelsMenu";
import type { FavouriteModelSlot } from "@/lib/favouriteModels";
import { AttachButton, DropHint, useAttachments, type AttachmentDraft } from "./useImageAttachments";
import { subscribeComposerFiles } from "@/lib/browserAnnotations";
import { AttachmentChips } from "./ComposerAttachments";
import { ComposerAiEditor, type AiEditorRangeEdit, type AiEditorSelection } from "./ComposerAiEditor";
import { ComposerHistorySearch } from "./ComposerHistorySearch";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu";
import { ComposerOptionsMenu } from "./ComposerOptionsMenu";
import { composerPlaceholder } from "./composerPlaceholder";
import { filterModels, ModelSearchInput, nextEffortChoice } from "./ModelPickerSearch";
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
  stashSessionDraft,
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
  applyModelLoadoutSlot,
  filterUnifiedModels,
  isFavoriteModel,
  parseLoadoutHotkey,
  providerDisplayName,
  toggleFavoriteModel,
  useFavoriteModels,
  type LoadoutSlotIndex,
  type ModelLoadoutSlot,
  type UnifiedModelChoice,
} from "@/lib/modelLoadouts";
import { ModelLoadoutsPicker } from "./ModelLoadoutsPicker";
import { cancelSideQuestionThread, formatSideAnswerForDraft, type SideQuestionResponder } from "@/lib/sideQuestions";
import { SideQuestionDrawer } from "./SideQuestionDrawer";

const NO_COMMANDS: ComposerCommandList = { commands: [], note: null };

/** Break the line at the caret, through the input event the draft is read from. */
export function insertNewLine(el: HTMLTextAreaElement) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const next = el.value.slice(0, start) + "\n" + el.value.slice(end);
  if (el instanceof HTMLTextAreaElement) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, next);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    (el as { value: string }).value = next;
  }
  el.setSelectionRange(start + 1, start + 1);
}
// Matches the textarea's max-h-60: about ten lines before it scrolls.
const MAX_HEIGHT = 240;
const aiEditorOn = () => getPrefs().aiEditor;
const richComposerOn = () => getPrefs().richComposer;
const autocorrectPrefOn = () => getPrefs().autocorrect;
/** A picker row that is a teammate (PRO-141): their user id follows. */
const PERSON = "person:";
const NO_HISTORY: string[] = [];

/**
 * Circular primary action button (Send / Stop) in the Onyx composer toolbar.
 */
const CORNER = "rounded-full";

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
  disabled = false,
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
  mcpStatus,
  aiEditor = null,
  aiEditorUnavailable = null,
  planOpen = false,
  editingHeldIndex = null,
  waking = false,
  onLinkIssue,
  narrow: narrowOverride,
  richEditor: richEditorOverride,
  linkedDirs,
  onRemoveLinkedDir,
  turnTrack,
  onTurnTrackChange,
  canSteer,
  queuedCount = 0,
  onSendWithTrack,
  pasteAsChip = false,
  threadLabels,
  onApplyModelLoadout,
  unifiedModels,
  onAskSideQuestion,
  onCancelSideQuestion,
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
  /** Nothing can be typed or sent (shown with `disabledReason`); stopping stays with the owner. */
  disabled?: boolean;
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
  onAppSlashCommand?: (command: AppSlashCommandName, args: string) => Promise<boolean> | boolean;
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
}) {
  const { models: listed, refresh: refreshPickerModels, loaded: modelsLoaded } = usePickerModels(useModels(tab.harness), !modelsAreLocal, modelClient, tab.harness);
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
  const [checkingMentions, setCheckingMentions] = useState(false);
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
  const [modelQuery, setModelQuery] = useState("");
  const [allProvidersOpen, setAllProvidersOpen] = useState(false);
  const favoriteModels = useFavoriteModels();
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const modelMenu = useRowMenu({
    onOpenChange: (open) => {
      if (open) {
        void refreshPickerModels();
      } else {
        setModelQuery("");
        setAllProvidersOpen(false);
      }
    },
  });
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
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
    el.style.height = "0px";
    const content = el.scrollHeight;
    el.style.height = content > 0 ? Math.min(content, MAX_HEIGHT) + "px" : previous;
  }, []);

  // autoFocus follows the selected tab, so a switch re-fits before paint.
  useLayoutEffect(fit, [fit, draft, autoFocus]);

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
  }, [fit]);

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
  const pluginCommands = useMemo(() => getActivePluginSlashCommands(marketplacePlugins), [marketplacePlugins]);
  const hasAppCommands = !!onAppSlashCommand && (!availableAppCommands || availableAppCommands.length > 0);
  const pickerOpen =
    !!token &&
    token.kind !== "pr" &&
    dismissedToken !== tokenKey &&
    (token.kind === "mention"
      ? (!!fileSource || !!mentionExtras || mentioning)
      : token.kind === "snippet"
        ? snippets.length > 0
        : hasAppCommands || allowSwarm || !!onSwarmCreated || commands.length > 0 || pluginCommands.length > 0 || snippets.length > 0 || !!commandList?.note);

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

  const swarmCommandShown = Boolean(allowSwarm || onSwarmCreated || (!remote && onAppSlashCommand));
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
  }, [token, tab.harness, tab.fastMode, tab.id, commands, pluginCommands, fileHits, fileSource, snippets, onAppSlashCommand, availableAppCommands, allowSwarm, onSwarmCreated, remote, mentionExtras, subagents, terminalMenuExpanded, mentioning, peopleList, collab.participants]);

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
  const showAiEditor = useSyncExternalStore(subscribePrefs, aiEditorOn, aiEditorOn);
  const richComposerPref = useSyncExternalStore(subscribePrefs, richComposerOn, richComposerOn);
  const autocorrectOn = useSyncExternalStore(subscribePrefs, autocorrectPrefOn, autocorrectPrefOn);
  const contextQuotaIndicator = useSyncExternalStore(subscribePrefs, () => getPrefs().contextQuotaIndicator, () => getPrefs().contextQuotaIndicator);
  const useRichEditor = richEditorOverride ?? richComposerPref;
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
    if (!result.ok) return;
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
    const rawText = override ?? draft;
    const text = expandPasteChipsForSend(rawText, pasteChips).trim();
    // Sending means the reader is done talking. The mic closes first and the
    // message goes once the recogniser has put its last words in the draft:
    // sent now, those words would be left out, or land in the cleared draft.
    if (override === undefined && dictation.dictating) {
      // Already finishing (the mic toggled off): asking again would stop nothing.
      if (dictation.state.phase !== "finishing") dictation.stop();
      setSendAfterDictation({ alternate, stage: "waiting" });
      return;
    }
    if ((!text && !sendable.length) || disabled || heldReason || prMention.attaching || checkingMentions) return;
    if (!sendable.length && !pasteChips.length && onAppSlashCommand) {
      const appCommand = parseAppSlashCommand(text);
      if (appCommand && (!availableAppCommands || availableAppCommands.includes(appCommand.name))) {
        const handled = await onAppSlashCommand(appCommand.name, appCommand.args);
        if (handled) {
          onDraftChange("");
          ref.current?.focus({ preventScroll: true });
          return;
        }
      }
    }
    const parsedSwarm = !remote || allowSwarm || onSwarmCreated ? parseSwarmCommand(text) : null;
    if (parsedSwarm !== null) {
      const problem = swarmCommandProblem(text, !!sendable.length);
      if (problem) {
        setSwarmError(problem);
        return;
      }
      setSwarmError(null);
      try {
        const store = getSessionStore();
        const sessionId =
          store.sessions.find((s) => s.tabs.some((t) => t.id === tab.id))?.id ??
          store.selectedSessionId ??
          undefined;
        const coordinatorModel = parsedSwarm.coordinatorModel ?? (tab.model?.trim() || undefined);
        const rootDir = cwd || ".";
        const snapshot = await createSwarm({
          title: deriveSwarmTitle(parsedSwarm.goal, parsedSwarm.title),
          goal: parsedSwarm.goal,
          rootDir,
          ...(coordinatorModel ? { coordinatorModel } : {}),
          ...(sessionId ? { sessionId } : {}),
          tabId: tab.id,
        });
        notifySwarmLaunched(snapshot);
        onSwarmCreated?.(snapshot);

        const coordinatorPrompt = buildSwarmCoordinatorPrompt(parsedSwarm, {
          swarmId: snapshot.swarmId,
          tabModel: coordinatorModel ?? null,
          title: snapshot.title,
          rootDir,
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
        showError("Couldn't start swarm", error);
      }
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
          title: "Goals work in Codex chats only",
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
      if (override === undefined && expandPasteChipsForSend(latestDraft.current, pasteChips).trim() !== text) return;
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
      busy && resolvedAction === "queue"
        ? null
        : { text, images: previews, ...(fileNames.length ? { files: fileNames } : {}), pressedAt: Date.now(), afterSeq };
    const operation = beginComposerSend(sendScope, pendingPayload);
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
    onDraftChange(completeHistory() ?? "");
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
  }, [draft, pasteChips, sendable, attach, disabled, heldReason, prMention.attaching, onSend, onSendWithTrack, busy, hasExplicitTurnTrack, activeTurnTrack, effectiveCanSteer, followUps, sentAfter, onDraftChange, recall.captureSend, sendScope, tab.id, tab.harness, tab.title, tab.model, cwd, commands, onOpenCodexTab, onAppSlashCommand, availableAppCommands, allowSwarm, onSwarmCreated, remote, dictation.prepareSend, dictation.dictating, dictation.state.phase, dictation.stop, people, mentioning, peopleList, checkingMentions]);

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
    // PRO-611: 5-slot model loadout chord (Alt+1..5 or Ctrl+Cmd+1..5).
    if (!disabled && !modelLock && !dictation.dictating) {
      const loadoutSlot = parseLoadoutHotkey(e.nativeEvent, "chord");
      if (loadoutSlot) {
        const applied = applyModelLoadoutSlot(loadoutSlot, {
          onSelectModel: onSetModel,
          onSelectEffort: onSetEffort,
          onApplySlot: handleApplyModelLoadout,
        });
        if (applied) {
          e.preventDefault();
          return;
        }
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
        ? "Interrupt and send now"
        : followUps === "hold"
          ? "Hold until the turn ends"
          : "Send";
  const sendHint = busy && followUps && alternateKeys
    ? `${sendLabel} · ${alternateKeys} ${followUps === "hold" ? "interrupts and sends" : "holds until the turn ends"}`
    : sendLabel;
  const basePlaceholder = composerPlaceholder({
    busy,
    followUps,
    disabled,
    waking,
    heldReason,
    planOpen,
    editingHeldIndex,
  });
  const currentHarnessLower = tab.harness.trim().toLowerCase();
  const filteredModels = useMemo(() => filterModels(models, modelQuery), [models, modelQuery]);
  const otherProviderChoices = useMemo(
    () =>
      unifiedModelChoices.filter(
        (choice) => choice.provider.trim().toLowerCase() !== currentHarnessLower,
      ),
    [unifiedModelChoices, currentHarnessLower],
  );
  const filteredOtherProviderChoices = useMemo(
    () => filterUnifiedModels(otherProviderChoices, modelQuery, favoriteModels),
    [otherProviderChoices, modelQuery, favoriteModels],
  );
  const sortedUnifiedModelChoices = useMemo(
    () => filterUnifiedModels(unifiedModelChoices, "", favoriteModels),
    [unifiedModelChoices, favoriteModels],
  );
  const hasOtherProviders = otherProviderChoices.length > 0;
  const modelSearchHint = joinKeycaps(keysOf("composer.openModelPicker"));
  const sideQuestionShortcutHint = joinKeycaps(keysOf("composer.sideQuestion"));
  const cycleEffortHint = joinKeycaps(keysOf("composer.cycleEffort"));
  const snippetsShortcutHint = joinKeycaps(keysOf("composer.snippets"));
  const canPlanMode = PERMISSION_MODES.some((m) => m.id === "plan");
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
  // The model picker's label, and its tooltip: the whole of it when the button has to truncate.
  // An alias reads as the version it is running, once someone has said which.
  const noModelsFound = noModels && modelsLoaded && !retryingModels;
  // It keeps the session's own model when the agent lists none: "None found" is said in the menu, not here.
  const modelName = model ? runningModelName(model, reportedModel) : tab.model ? prettyModelId(tab.model) : "Model";
  const runs = model ? aliasRuns(model, reportedModel) : null;
  const effortName = tab.effort && (noModels || model?.efforts.length) ? (EFFORT_LABEL[tab.effort] ?? tab.effort) : null;
  // A level the agent reported that this model's list does not carry is still the one in use.
  const efforts = effortChoices(model, tab.effort);
  // The pickers show what the agent is running. A choice it has not confirmed yet is said beside them, not shown as made.
  // A switch said with its Undo below is not said twice.
  const pendingNote = pendingSettingsNote(switched && tab.requestedModel === switched.to ? { ...tab, requestedModel: null } : tab, models, busy);
  const modelTitle = `Model: ${model?.alias ? `${model.label} (latest${runs ? `, running ${prettyModelId(runs)}` : ""})` : modelName}${effortName ? ` · ${effortName}` : ""}`;
  const permissionLabel = modeLabel(tab.permissionMode);
  const modelLock = settingsLockedReason ?? modelLockedReason;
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
  const labelOf = (id: string) => models.find((m) => m.id === id)?.label ?? prettyModelId(id);
  const pickModel = (id: string) => {
    if (id === model?.id) return;
    if (midChat) setConfirmModel(id);
    else onSetModel(id);
  };
  const selectUnifiedModel = (choice: UnifiedModelChoice) => {
    const normalizedProvider = choice.provider.trim().toLowerCase();
    if (normalizedProvider === currentHarnessLower) {
      pickModel(choice.model);
    } else {
      handleApplyModelLoadout(
        {
          provider: normalizedProvider,
          model: choice.model,
          effort: choice.defaultEffort ?? null,
          label: choice.label,
        },
        1,
      );
    }
    modelMenu.root.onOpenChange(false);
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
  const reviewsReady = pendingReviewCount(tab.id, draft);

  return (
    // A column that may shrink (`min-h-0`) when the chat is too short for it: the microphone row gives up its height and scrolls.
    <div ref={containerRef} className="@container mx-auto flex min-h-0 w-full max-w-[var(--conversation-max-width,780px)] flex-col justify-end px-6 pb-4 pt-2 @max-[520px]:px-3.5" data-tab-composer={tab.id}>
      {disabledReason && <div className="mb-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">{disabledReason}</div>}
      {mentionRefused && people && <MentionRefusal refused={mentionRefused} onShare={people.share} onDismiss={() => setMentionRefused(null)} />}
      <DictationStatus dictation={dictation} />
      <VoiceModeTray session={voiceMode} />
      {reviewsReady > 0 && (
        <div data-testid="review-comments-ready" className="mb-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <MessageSquare aria-hidden className="size-3.5 shrink-0 text-mention" />
          <span className="shrink-0">{reviewsReady} review {reviewsReady === 1 ? "comment" : "comments"} ready to send</span>
          <span className="min-w-0 truncate text-faint">· {reviewsReady === 1 ? "it goes" : "they go"} to the agent as one message</span>
        </div>
      )}
      {reviewReceiptError && <div role="alert" className="mb-2 text-xs text-warning">Message accepted, but review comments could not be marked Sent: {reviewReceiptError.message} <button type="button" onClick={() => void reviewReceiptError.retry().then(() => setReviewReceiptError(null), (error) => setReviewReceiptError({ ...reviewReceiptError, message: String(error) }))}>Retry marking Sent</button></div>}
      {confirmModel && <ModelSwitchConfirm model={labelOf(confirmModel)} onCancel={() => setConfirmModel(null)} onConfirm={confirmSwitch} />}
      <FastModeNoticeBar
        notice={tab.fastModeNotice}
        effective={tab.fastMode}
        requested={tab.requestedFastMode}
        onDismiss={onDismissFastModeNotice}
      />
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
          "relative rounded-[16px] border-[0.5px] border-hairline bg-composer px-3.5 pt-3 pb-2.5 shadow-[var(--shadow-composer),inset_0_0_0_0.5px_var(--card-edge,transparent)] transition-[border-color,box-shadow] focus-within:border-foreground/20",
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
        {isPlanMode && (
          <div
            data-testid="composer-plan-mode-banner"
            className="mb-2 flex items-center justify-between gap-2 border-b border-info/20 pb-2 text-xs text-info"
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
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-info/30 bg-info/10 px-2 py-0.5 text-2xs font-medium text-info transition-colors outline-none hover:bg-info/18 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
            >
              <span>Exit plan mode</span>
              {planShortcutHint && <span className="font-mono text-2xs text-info/75">{planShortcutHint}</span>}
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
              <div className="space-y-2 px-2 py-2 text-xs text-muted-foreground" data-testid="terminal-output-empty">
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
                className="rounded-full bg-veil-raised px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-veil-strong hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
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
                    className="inline-flex max-w-full items-center gap-1 rounded-control bg-veil-strong px-2 py-0.5 text-xs text-foreground transition-colors"
                  >
                    <FileText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <button
                      type="button"
                      onClick={() => setExpandedPasteId(isPreviewOpen ? null : chip.id)}
                      aria-expanded={isPreviewOpen}
                      data-testid={`paste-chip-preview-toggle-${chip.id}`}
                      title="Toggle snippet preview"
                      className="max-w-[220px] truncate text-left font-mono text-2xs hover:underline outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 rounded"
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
                className="max-h-32 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-surface-subtle/75 p-2 font-mono text-2xs text-muted-foreground whitespace-pre-wrap break-words"
              >
                {pasteChips.find((chip) => chip.id === expandedPasteId)?.preview}
              </pre>
            )}
          </div>
        )}
        {sessionStashes.length > 0 && !draft && pasteChips.length === 0 && !disabled && (
          <div
            data-testid="stashed-draft-banner"
            className="mb-1.5 flex items-center gap-1.5 px-1 text-2xs text-muted-foreground"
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
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-info/15 px-2 py-0.5 text-xs text-info"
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
          <div className="mb-1 px-1.5 text-xs text-warning" role="status" data-testid="attach-notice">
            {attach.notice}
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
            className="max-h-60 w-full resize-none scrollbar-visible bg-transparent px-1.5 py-1 text-sm leading-relaxed outline-none placeholder:text-faint"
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
            canPlanMode={canPlanMode}
            planModeActive={pickedMode === "plan"}
            planModeLocked={modeLock}
            onTogglePlanMode={() => (isPlanMode ? exitPlanMode() : chooseMode(tab.harness, "plan", onSetMode))}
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
              showTurnTrackPill ? (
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
          />

          <DropdownMenu {...modelMenu.root}>
            <DropdownMenuTrigger asChild {...modelMenu.trigger}>
              {/* In a narrow composer the label truncates inside the button; its icon and chevron stay (`min-w-12`). */}
              <Button variant="ghost" size="sm" className="h-7 min-w-12 max-w-max flex-[1_1_3rem] gap-1.5 overflow-hidden rounded-full border border-transparent px-2 text-xs text-muted-foreground hover:bg-veil-raised hover:text-foreground" disabled={!!modelLock} title={modelLock ?? modelTitle} aria-label={modelLock ? `Model: ${modelLock}` : undefined} data-testid="model-picker">
                <AgentMark id={tab.harness} className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate text-foreground/90">{modelName}</span>
                {/* The effort is a setting of its own, a step quieter than the model. */}
                {effortName ? <span className="min-w-0 truncate text-muted-foreground">{effortName}</span> : null}
                {tab.harness === "claude" && <FastModeChip effective={tab.fastMode} requested={tab.requestedFastMode} />}
                <ChevronDown className="-ml-1.5 size-3 shrink-0 text-faint" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-[15rem] max-w-[20rem] overflow-y-auto overscroll-contain scrollbar-thin"
            >
              {(!noModels || hasOtherProviders) && (
                <ModelSearchInput
                  value={modelQuery}
                  onChange={setModelQuery}
                  inputRef={modelSearchRef}
                  shortcutHint={modelSearchHint}
                />
              )}
              {modelQuery.trim() ? (
                filteredModels.length === 0 && filteredOtherProviderChoices.length === 0 ? (
                  <div className="px-2.5 py-3 text-xs text-muted-foreground" data-testid="model-picker-no-match">
                    No models match “{modelQuery.trim()}”
                  </div>
                ) : (
                  <div className="max-h-64 overflow-y-auto overscroll-contain scrollbar-thin py-1">
                    {filteredModels.length > 0 && (
                      <DropdownMenuRadioGroup value={model?.id ?? ""} onValueChange={(id) => { pickModel(id); modelMenu.root.onOpenChange(false); }}>
                        {filteredModels.map((m) => {
                          const note = m.id === tab.requestedModel ? "switching…" : m.id === model?.id && runs ? `latest · ${prettyModelId(runs)}` : modelNote(m, models);
                          const starred = isFavoriteModel(tab.harness, m.id);
                          return (
                            <div key={m.id} className="flex items-center gap-0.5 pr-1">
                              <DropdownMenuRadioItem
                                value={m.id}
                                data-testid={`unified-model-${tab.harness}-${m.id}`}
                                disabled={!modelsAreLocal && !listed.some((choice) => choice.id === m.id)}
                                className="min-w-0 flex-1"
                              >
                                {m.label}
                                {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
                              </DropdownMenuRadioItem>
                              <button
                                type="button"
                                disabled={!!modelLock}
                                aria-pressed={starred}
                                aria-label={starred ? `Unstar ${m.label}` : `Star ${m.label}`}
                                data-testid={`favorite-toggle-${tab.harness}-${m.id}`}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  toggleFavoriteModel({ provider: tab.harness, model: m.id, label: m.label });
                                }}
                                className={cn(
                                  "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                  starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                                )}
                              >
                                <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                              </button>
                            </div>
                          );
                        })}
                      </DropdownMenuRadioGroup>
                    )}
                    {filteredOtherProviderChoices.length > 0 && (
                      <div
                        data-testid="model-picker-all-providers"
                        className={cn("space-y-0.5 px-1", filteredModels.length > 0 && "mt-1 border-t border-hairline pt-1.5")}
                      >
                        <div className="px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                          All providers
                        </div>
                        {filteredOtherProviderChoices.map((choice) => {
                          const starred = isFavoriteModel(choice.provider, choice.model);
                          return (
                            <div
                              key={`${choice.provider}::${choice.model}`}
                              className="flex items-center gap-1 rounded-control px-1 py-0.5 text-xs transition-colors hover:bg-surface-hover"
                            >
                              <button
                                type="button"
                                disabled={!!modelLock}
                                data-testid={`unified-model-${choice.provider}-${choice.model}`}
                                onClick={() => selectUnifiedModel(choice)}
                                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                              >
                                <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs text-muted-foreground">
                                  {providerDisplayName(choice.provider)}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                  {choice.label}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={!!modelLock}
                                aria-pressed={starred}
                                aria-label={starred ? `Unstar ${choice.label}` : `Star ${choice.label}`}
                                data-testid={`favorite-toggle-${choice.provider}-${choice.model}`}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  toggleFavoriteModel({
                                    provider: choice.provider,
                                    model: choice.model,
                                    label: choice.label,
                                  });
                                }}
                                className={cn(
                                  "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                  starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                                )}
                              >
                                <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )
              ) : (
                <>
              {onApplyFavouriteSlot && (
                <FavouriteModelsMenu
                  currentHarness={tab.harness}
                  currentModel={model?.id ?? tab.model}
                  currentEffort={tab.effort ?? model?.defaultEffort ?? null}
                  currentFast={tab.fastMode === true}
                  disabled={!!modelLock}
                  onApplySlot={onApplyFavouriteSlot}
                />
              )}
              {favoriteModels.length > 0 && (
                <>
                  <div data-testid="model-picker-favorites" className="px-1 py-1">
                    <div className="flex items-center gap-1 px-1.5 pb-1 text-2xs font-medium text-muted-foreground">
                      <Star aria-hidden className="size-3 fill-current text-warning" />
                      <span>Favorites</span>
                    </div>
                    <div className="max-h-28 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-thin">
                      {favoriteModels.map((fav) => {
                        const favProviderLower = fav.provider.trim().toLowerCase();
                        const matchedChoice = unifiedModelChoices.find(
                          (c) => c.provider.trim().toLowerCase() === favProviderLower && c.model === fav.model,
                        );
                        const favLabel = matchedChoice?.label ?? fav.label ?? prettyModelId(fav.model);
                        const isCurrent =
                          favProviderLower === currentHarnessLower &&
                          fav.model === (model?.id ?? tab.model);
                        return (
                          <div
                            key={`${fav.provider}::${fav.model}`}
                            className={cn(
                              "flex items-center gap-1 rounded-control px-1 py-0.5 text-xs transition-colors",
                              isCurrent ? "bg-veil-strong text-foreground" : "hover:bg-surface-hover",
                            )}
                          >
                            <button
                              type="button"
                              disabled={!!modelLock}
                              data-testid={`model-picker-favorite-${fav.provider}-${fav.model}`}
                              onClick={() =>
                                selectUnifiedModel(
                                  matchedChoice ?? {
                                    provider: fav.provider,
                                    model: fav.model,
                                    label: favLabel,
                                  },
                                )
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                            >
                              <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs text-muted-foreground">
                                {providerDisplayName(fav.provider)}
                              </span>
                              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                {favLabel}
                              </span>
                              {isCurrent && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                            </button>
                            <button
                              type="button"
                              disabled={!!modelLock}
                              aria-pressed
                              aria-label={`Unstar ${favLabel}`}
                              data-testid={`model-picker-favorite-unstar-${fav.provider}-${fav.model}`}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                toggleFavoriteModel({
                                  provider: fav.provider,
                                  model: fav.model,
                                  label: favLabel,
                                });
                              }}
                              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-warning transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                            >
                              <Star aria-hidden className="size-3 fill-current" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="model-picker-agent">
                  <span className="flex-1">Agent</span>
                  <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{agentName(tab.harness)}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[15rem]">
                  <DropdownMenuLabel>Agent</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={tab.harness}>
                    <DropdownMenuRadioItem value={tab.harness}>
                      <AgentMark id={tab.harness} decorative />
                      {agentName(tab.harness)}
                    </DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="model-picker-model">
                  <span className="flex-1">Model</span>
                  <span className={cn("ml-auto max-w-[10rem] truncate pl-3 text-xs", noModelsFound ? "text-destructive" : "text-faint")} data-testid="model-picker-model-value">{modelRowValue}</span>
                </DropdownMenuSubTrigger>
                {noModels ? (
                  // The card stands beside the Model row, where the models would be.
                  <DropdownMenuSubContent className="w-80 p-0">
                    <ModelPickerEmpty
                      agent={agentName(tab.harness)}
                      signIn={SIGN_INS[tab.harness]}
                      other={agentHandoff?.run ? agentHandoff.name : undefined}
                      loading={!modelsLoaded}
                      retrying={retryingModels}
                      onRetry={retryModels}
                      onOpenSettings={requestAgentSettings}
                    />
                  </DropdownMenuSubContent>
                ) : (
                  <DropdownMenuSubContent className="min-w-[14rem]">
                    <DropdownMenuRadioGroup value={model?.id ?? ""} onValueChange={pickModel}>
                      {modelGroups(models).map((group) => (
                        <Fragment key={group.title ?? "models"}>
                          {group.title ? <DropdownMenuLabel className="pt-2">{group.title}</DropdownMenuLabel> : null}
                          {group.models.map((m) => {
                            // The ticked alias says what this session reported; the rest, what the CLI listed.
                            const note = m.id === tab.requestedModel ? "switching…" : m.id === model?.id && runs ? `latest · ${prettyModelId(runs)}` : modelNote(m, models);
                            const starred = isFavoriteModel(tab.harness, m.id);
                            return (
                              <div key={m.id} className="flex items-center gap-0.5 pr-1">
                                <DropdownMenuRadioItem
                                  value={m.id}
                                  disabled={!modelsAreLocal && !listed.some((choice) => choice.id === m.id)}
                                  className="min-w-0 flex-1"
                                >
                                  {m.label}
                                  {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
                                </DropdownMenuRadioItem>
                                <button
                                  type="button"
                                  disabled={!!modelLock}
                                  aria-pressed={starred}
                                  aria-label={starred ? `Unstar ${m.label}` : `Star ${m.label}`}
                                  data-testid={`favorite-toggle-${tab.harness}-${m.id}`}
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    toggleFavoriteModel({ provider: tab.harness, model: m.id, label: m.label });
                                  }}
                                  className={cn(
                                    "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                    starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                                  )}
                                >
                                  <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                                </button>
                              </div>
                            );
                          })}
                        </Fragment>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                )}
              </DropdownMenuSub>
              {model && efforts.length ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger data-testid="model-picker-effort">
                    <span className="flex-1">Effort</span>
                    <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{effortName ?? (model.defaultEffort ? (EFFORT_LABEL[model.defaultEffort] ?? model.defaultEffort) : "Default")}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-[12rem]">
                    <DropdownMenuRadioGroup value={tab.effort ?? model.defaultEffort ?? ""} onValueChange={(v) => onSetEffort(v)}>
                      {efforts.map((e) => (
                        <DropdownMenuRadioItem key={e} value={e}>
                          {EFFORT_LABEL[e] ?? e}
                          {e === tab.requestedEffort ? <span className="ml-1.5 text-faint">switching…</span> : null}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                    {cycleEffortHint && (
                      <>
                        <DropdownMenuSeparator />
                        <div className="flex items-center justify-between px-2 py-1 text-2xs text-faint" data-testid="model-picker-cycle-effort-hint">
                          <span>Cycle effort</span>
                          <span className="font-mono">{cycleEffortHint}</span>
                        </div>
                      </>
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {onSetFastMode && (
                <FastModeMenuRow
                  harness={tab.harness}
                  modelId={model?.id ?? tab.model}
                  modelLabel={modelName}
                  effective={tab.fastMode}
                  requested={tab.requestedFastMode}
                  disabled={!!modelLock}
                  onToggle={onSetFastMode}
                />
              )}
              {hasOtherProviders && (
                <>
                  <DropdownMenuSeparator />
                  <div className="px-1 py-0.5">
                    <button
                      type="button"
                      aria-expanded={allProvidersOpen}
                      data-testid="model-picker-all-providers-toggle"
                      onClick={() => setAllProvidersOpen((prev) => !prev)}
                      className="flex w-full items-center gap-1.5 rounded-control px-1.5 py-1 text-left text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                    >
                      {allProvidersOpen ? (
                        <ChevronDown aria-hidden className="size-3 shrink-0" />
                      ) : (
                        <ChevronRight aria-hidden className="size-3 shrink-0" />
                      )}
                      <span className="flex-1">All providers</span>
                      <span className="text-2xs tabular-nums text-faint">{sortedUnifiedModelChoices.length}</span>
                    </button>
                    {allProvidersOpen && (
                      <div
                        data-testid="model-picker-all-providers"
                        className="mt-1 max-h-40 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-thin"
                      >
                        {sortedUnifiedModelChoices.map((choice) => {
                          const starred = isFavoriteModel(choice.provider, choice.model);
                          const isCurrent =
                            choice.provider.trim().toLowerCase() === currentHarnessLower &&
                            choice.model === (model?.id ?? tab.model);
                          return (
                            <div
                              key={`${choice.provider}::${choice.model}`}
                              className={cn(
                                "flex items-center gap-1 rounded-control px-1 py-0.5 text-xs transition-colors",
                                isCurrent ? "bg-veil-strong text-foreground" : "hover:bg-surface-hover",
                              )}
                            >
                              <button
                                type="button"
                                disabled={!!modelLock}
                                data-testid={`unified-model-${choice.provider}-${choice.model}`}
                                onClick={() => selectUnifiedModel(choice)}
                                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                              >
                                <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs text-muted-foreground">
                                  {providerDisplayName(choice.provider)}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                  {choice.label}
                                </span>
                                {isCurrent && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                              </button>
                              <button
                                type="button"
                                disabled={!!modelLock}
                                aria-pressed={starred}
                                aria-label={starred ? `Unstar ${choice.label}` : `Star ${choice.label}`}
                                data-testid={`favorite-toggle-${choice.provider}-${choice.model}`}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  toggleFavoriteModel({
                                    provider: choice.provider,
                                    model: choice.model,
                                    label: choice.label,
                                  });
                                }}
                                className={cn(
                                  "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                  starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                                )}
                              >
                                <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="model-picker-loadouts">
                  <span className="flex-1">Quick Slots (1–5)</span>
                  <span className="ml-auto pl-3 font-mono text-2xs text-faint">Alt+1–5</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] w-72 overflow-y-auto p-2">
                  <ModelLoadoutsPicker
                    compact
                    currentProvider={tab.harness}
                    currentModel={model?.id ?? tab.model}
                    currentEffort={tab.effort ?? model?.defaultEffort ?? null}
                    currentLabel={modelName}
                    disabled={!!modelLock}
                    onApplySlot={(slot, slotNumber) => {
                      handleApplyModelLoadout(slot, slotNumber);
                      modelMenu.root.onOpenChange(false);
                    }}
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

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

          <div className="ml-auto flex shrink-0 items-center gap-1">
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
            <ComposerPermissionMenu
              picked={pickedMode ?? null}
              reported={tab.permissionMode}
              label={permissionLabel}
              requested={tab.requestedPermissionMode ?? null}
              lockReason={modeLock}
              disabled={disabled}
              heading={remote ? "Remote Permissions" : "Local Permissions"}
              settingsMode={getPrefs().lastMode}
              planShortcut={planShortcut}
              onOpenChange={setModeMenuOpen}
              onChoose={(mode) => chooseMode(tab.harness, mode, onSetMode)}
            />
            {showAiEditor && (
              <ComposerAiEditor
                draft={draft}
                selection={aiEditorSelection}
                backend={aiEditor}
                open={aiEditorOpen}
                onOpenChange={setAiEditorOpenWithSelection}
                // Its own button where it fits; a narrow composer keeps it in the + menu only.
                hideTrigger={isNarrow}
                disabled={disabled || !aiEditor || dictation.dictating || reviewsReady > 0 || !draft.trim()}
                reason={!aiEditor ? aiEditorUnavailable : dictation.dictating ? "Finish dictating first" : reviewsReady > 0 ? "Send or remove the review comments first" : !draft.trim() ? "Type something to edit" : null}
                canSend={!disabled && !heldReason && !sending && !checkingMentions && !prMention.attaching}
                onApply={(text, range) => {
                  const before = draft;
                  setAiEditorOpenWithSelection(false);
                  const nativeUndo = applyAiEditToComposer(text, range);
                  setAiApplied({ before, after: text, label: "AI Editor changed your draft.", nativeUndo });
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
                  className={cn(CORNER, "size-7")}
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
                    className={cn(CORNER, "size-7")}
                    variant={draft.trim() || sendable.length || pasteChips.length ? "accent" : "secondary"}
                    aria-label={sending ? "Sending" : "Send"}
                    aria-busy={sending}
                    disabled={disabled || !!heldReason || sending || checkingMentions || prMention.attaching || (!draft.trim() && !sendable.length && !pasteChips.length)}
                    onClick={() => void send()}
                  >
                    <ArrowRight className="size-3.5" />
                  </Button>
                </WithTooltip>
              </SetupCheckCoach>
            )}
          </div>
        </div>
      </div>
      {goalMissing ? (
        <div id={`${tab.id}-goal-missing`} role="alert" className="flex items-center gap-1.5 px-1 pt-1.5 text-xs text-destructive" data-testid="goal-missing">
          <CircleAlert aria-hidden className="size-3 shrink-0" />
          Type a goal after /goal, like “/goal ship saved views with tests”
        </div>
      ) : currentSwarmProblem ? (
        <div id={`${tab.id}-swarm-problem`} role="alert" className="flex items-center gap-1.5 px-1 pt-1.5 text-xs text-destructive" data-testid="swarm-problem">
          <CircleAlert aria-hidden className="size-3 shrink-0" />
          {currentSwarmProblem === "invalid_workers"
            ? `Worker count must be an integer between 1 and ${MAX_SWARM_WORKERS}.`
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
        <div role="status" className="flex items-center gap-1.5 px-2 pt-1.5 text-xs text-muted-foreground" data-testid="dictation-fix-offer">
          <span>Dictated text added.</span>
          <button
            type="button"
            className="rounded px-0.5 underline underline-offset-2 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            onClick={() => setAiEditorOpenWithSelection(true)}
          >
            Fix with AI Editor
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
        <div role="status" className="flex items-center gap-1.5 px-2 pt-1.5 text-xs text-muted-foreground" data-testid="ai-editor-applied">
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
      {setupRunning && <div className="mt-1.5 px-2 text-xs text-muted-foreground" role="status">Setup running</div>}
      {pendingNote && (
        <div className="mt-1.5 px-2 text-xs text-muted-foreground" role="status" data-testid="composer-settings-pending">
          {pendingNote}
        </div>
      )}
      {settingsNote && (
        <div className={cn("mt-1.5 px-2 text-xs", settingsNoteWarning ? "text-warning" : "text-muted-foreground")} role="status" data-testid="composer-settings-note">
          {settingsNote}
        </div>
      )}
    </div>
  );
}

const NO_TURNS: readonly Turn[] = [];


const isEmptyGoal = (draft: string) => goalCommand(draft) === "";
