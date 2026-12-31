import { midSentence } from "@/lib/midSentence";
import { basename } from "@/lib/paths";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { AllowNewMachines } from "@/components/cloud/AllowNewMachines";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { ProvidersPaused } from "@/lib/hiddenProviders";
import type { CloudProviderSummary } from "@/lib/api";
import { useDictationContext } from "@/lib/dictationContext";
import { cloudPipelineSettings } from "@/lib/issuePipeline";
import { useClaudeStandbyPrewarm } from "@/lib/claudePrewarm";
import { automates, launchOptions, usePipelineLaunch, pipelineSettings, preparePipelineLaunch } from "@/lib/pipelineLaunch";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { Popover } from "radix-ui";
import { ArrowUp, AtSign, Bug, Check, ChevronDown, CircleAlert, CircleDot, Cloud, FileCode2, FileText, Folder, FolderOpen, FolderGit2, GitBranch, GitFork, Github, GitPullRequest, GitPullRequestArrow, Keyboard, LogoLinear, MessageCircle, Network, Paperclip, Plus, Settings, ShieldCheck, SlashSquare, X, Zap } from "@/icons";
import { compareProjectNames, focusProjectSearchOnArrowUp, keepProjectSearchFocus as keepSearchFocus, ProjectPickerSearch } from "./ProjectPickerSearch";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { DictationStatus, MicButton, NEW_SESSION_TARGET, useDictationInto, useDictationShortcuts } from "@/components/chat/Dictation";
const ComposerAiEditor = lazy(() => import("@/components/chat/ComposerAiEditor").then((m) => ({ default: m.ComposerAiEditor })));
import { insertNewLine } from "@/components/chat/composerTextarea";
import { ComposerPermissionMenu } from "@/components/chat/ComposerPermissionMenu";
import { RunLocationPicker } from "@/components/chat/RunLocationPicker";
import {
  CLAUDE_CLOUD_HARNESS,
  cloudHarnessForLocal,
  isVendorCloudHarness,
  runtimeSupportsVendorCloud,
  vendorCloudSupportedOnHost,
} from "@/lib/vendorCloud";
import { claudeRootModeHint } from "@/lib/machineListen";
import { LaunchAutoPrMenu } from "@/components/chat/AutoPrMenu";
import { draftAiEditor } from "@/lib/aiEdit";
import { AttachButton, DropHint, useAttachments } from "@/components/chat/useImageAttachments";
import { AttachmentChips } from "@/components/chat/ComposerAttachments";
import { isRoleRefusal, refreshAccountRoles } from "@/lib/accountRoles";
import { useAccount } from "@/lib/account";
import { agent as agentApi, api, errorMessage, experimental, type FileInput, type ImageInput, type Issue, type PullRequest, type SlashCommand } from "@/lib/api";
import { issuePrompt, issuePromptWithComments, issueWorktreeName } from "@/lib/issueSession";
import { worktreeNameFromPrompt } from "@/lib/worktreeNames";
import { initialSessionTitle } from "@/lib/sessionNames";
import { clearNewSessionPreset, createChat, createQuickChat, linkSessionIssue, refreshHarnesses, runNewSessionHere, startSessionIn, startCloudSessionIn, selectProject, selectProjectInSidebar, selectSession, takeNewSessionPrompt, upsertSession, useSessionStore } from "@/lib/sessions";
import { dropOptimisticTabLog, reconcileOptimisticTabLog, showFirstMessage } from "@/lib/agentEvents";
import {
  createOptimisticSessionId,
  createOptimisticTabId,
  getOptimisticSessionHost,
  peekOptimisticRollback,
  subscribeOptimisticRollback,
  takeOptimisticRollback,
  type OptimisticRollback,
  type RollbackContext,
} from "@/lib/optimisticSession";
import { prepareNewSessionOverview } from "@/lib/newSessionOverview";
import { getDraft, setDraft } from "@/lib/drafts";
import { preloadChatChunks, preloadChatChunksNow } from "@/lib/preloadChunks";
import { fetchWorkStatus, peekWorkStatus } from "@/lib/startupCache";
import { rememberedRuntimeReading, useCloudModelClient, useRuntimeModels } from "@/lib/cloudModels";
import { cloudInstalledHarnesses } from "@/lib/cloudHarnesses";
import { chooseMode } from "@/lib/dialogs";
import { getFavourites, type ModelSwitchRequest } from "@/lib/favourites";
import { sayNoFavourite, useFavouriteModelShortcuts } from "@/lib/favouriteShortcuts";
import { useSessionAgent } from "@/lib/useSessionAgent";
import { EFFORT_LABEL, FIRST_RUN_PERMISSION_MODE, PERMISSION_MODES, runningModelName, useModels } from "@/lib/models";
import { buildUnifiedModelChoices } from "@/lib/modelLoadouts";
import { AgentModelMenu, useAgentModelMenu, type AgentModelMenuAgent } from "@/components/models/AgentModelMenu";
import { ComposerModelMenuContent } from "@/components/models/ComposerModelMenuContent";
import { readinessBlock, useAgentReadinessList } from "@/lib/agentReadiness";
import { AgentSetupNotice } from "./AgentSetup";
import { AccountRadioItems } from "./SessionAgentControls";
import { StartFromPicker, type BranchTarget, type StartFromTab } from "./StartFromPicker";
import { BaseBranchMenu } from "./BaseBranchMenu";
import type { DeskBox } from "@/components/desk/FrontDesk";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { usePrMention } from "@/components/chat/usePrMention";
import { CaretPopover } from "@/components/chat/CaretPopover";
import { PickerMenu, type PickerItem } from "@/components/chat/PickerMenu";
import { buildSlashPickerItems, parseAppSlashCommand, SNIPPET_PREFIX, SWARM_SLASH_COMMAND, type AppSlashCommandName, type SlashIconSource } from "@/components/chat/slashCommands";
import { useCommandChip } from "@/components/chat/CommandChip";
import { useActivePluginSlashCommands, useMarketplacePlugins } from "@/lib/marketplacePluginsState";
import { ALL_PLUGIN_COMMAND_NAMES } from "@/lib/pluginCommandMeta";
import { useNewSessionPicker } from "./useNewSessionPicker";
import { COMMANDS_RESTRICTED_NOTE, CloudImageError, remoteProjectFiles, type ComposerCommandList, type ComposerCommands, type ComposerFiles } from "@/lib/cloudComposer";
import { localCommands } from "@/lib/localCommands";
import { tokenAtCaret } from "@/lib/pickers";
import { loadSnippets, useSnippets } from "@/lib/snippets";
import { createSwarm, type SwarmRpcClient, type SwarmSnapshot } from "@/lib/swarmClient";
import { cloudWorkspaceKey, machineProjectKey, parseCloudWorkspaceKey } from "@/types/target";
import { getMachineAutomations, subscribeMachineAutomations, subscribeMachinePipelines } from "@/lib/machineAutomations";
import {
  buildSwarmCoordinatorPrompt,
  deriveSwarmTitle,
  MAX_SWARM_WORKERS,
  notifySwarmLaunched,
  parseSwarmCommand,
  swarmCommandProblem,
  toggleSwarmSlashPrefix,
  type ParsedSwarmCommand,
} from "@/lib/swarmCommand";
import {
  commitSwarmTaskLaunchToStickyConfig,
  newSessionSwarmScopeKey,
  promoteSessionStickyToNewSession,
  resolveEffectiveSwarmConfig,
  resolveSwarmTaskLaunch,
  useCachedOrchestratorSettings,
  useSyncedSwarmStickyConfig,
} from "@/lib/swarmConfig";
import { PipelineLaunchControls } from "./PipelineLaunchControls";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { usePromptTextProps } from "@/lib/autocorrect";
import { openLocalProject, openProjectStart } from "@/lib/projectStart";
import { keycaps, matchesShortcut, useKeymap, joinKeycaps } from "@/lib/shortcuts";
import { stopDictation } from "@/lib/dictation";
import { starterTasks, useTopEntries, type StarterTask } from "@/lib/starterTasks";
import { cn } from "@/lib/cn";
import { ORCHESTRATE_TITLE, orchestratePrompt, useOrchestrateOffered } from "@/lib/orchestrateStart";
import { showRunView } from "@/lib/orchestration";
import { WithTooltip } from "@/components/ui/tooltip";
import type { BranchInfo, SessionEntry, WorkStatus } from "@/types/session";
import { cloudPlacementError, cloudStartError, quoteText, useCloudDraft, useCloudIdleOptions, useCloudProjectChoices } from "./CloudNewSession";
import { CloudResumeStatus } from "@/components/cloud/CloudResumeStatus";
import { CloudStartSession, useCloudStart } from "./CloudStartSession";
import { IdleSuspendSelect } from "@/components/cloud/IdleSuspendSelect";
import { initialIdleSuspend } from "@/lib/idleSuspend";
import { findCloudWorkspace, getCloudCatalog, useCloudCatalog } from "@/lib/cloudCatalog";
import { CloudStartFailed } from "@/lib/cloudConnections";
import { operationFailureText, resumeFailed } from "@/lib/cloudLifecycle";
import { PHASES, failureMessage, isClientError, phaseOf } from "@/lib/cloudCreate";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { RunningLimitNotice } from "@/components/cloud/RunningLimitNotice";
import { AgentLoginsLink } from "@/components/cloud/AgentLoginsLink";
import { NEW_SESSION_ADMIN_REASON } from "@/lib/cloudCollab";
import { RUNNING_LIMIT_CODE, runningLimitMessage, runningLimitReached } from "@/lib/runningLimit";
import { confirmCloudCreate, planCloudStart, prepareCloudCreate, sessionPlacementReady, startInWorkspace, type CloudCreatePlacement, type CloudSessionRequest, type PreparedCreate } from "@/lib/cloudNewSession";
import { CloudPlacementChips, CloudPlacementReadiness, useCloudPlacement, type PlacementChoice } from "./CloudPlacement";
import { WorkspaceRpcError } from "@terminalx/portable/workspace";
import { refreshPairedMachines } from "@/lib/machineConnections";
import { CreateAttempt, agentSignIn, createMachineSession } from "@/lib/machineNewSession";
import { AddMachineDialog } from "@/components/machines/AddMachineDialog";
import { MachineBranchMenu, MachineFormLine, MachineProjectMenu, WhereMenu, takeNewSessionSeed, useMachineDraft, useNewSessionSeed, type CloudWhere } from "./MachineNewSession";

/** Why a create on a machine did not happen, in words; a lost answer says pressing Create again is safe. */
export function machineStartError(error: unknown, name: string): string {
  if (error instanceof CloudImageError) {
    return error.message;
  }
  if (error instanceof WorkspaceRpcError) {
    const message = typeof error.message === "string" ? error.message.trim() : "";
    return message ? message.slice(0, 300) : `${name} refused the new session (${error.code}).`;
  }
  return `${name} stopped answering before it confirmed the session. Press Create again: it does not start a second one.`;
}

/** Map a cloud VM's advertised repository directory to the `git.branches` repo name. */
function cloudBranchesRepo(directory: string | null | undefined): string | null {
  if (!directory) return null;
  const trimmed = directory.replace(/\/+$/, "");
  for (const prefix of ["/var/lib/terminalx/workspace/", "/srv/terminalx/state/workspace/"]) {
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length) || ".";
  }
  if (trimmed === "/var/lib/terminalx/workspace" || trimmed === "/srv/terminalx/state/workspace") return ".";
  return trimmed.startsWith("/") ? null : trimmed;
}

/** The first line of a setup script, with a mark when there is more, or null when none is saved. */
function setupScriptSummary(script: string | undefined): string | null {
  const lines = (script ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[0] + (lines.length > 1 ? " …" : "") : null;
}

/** Solid monochrome TerminalX geometric mark centered above the Home / New Session heading. */
function TerminalXEmblem({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      data-testid="home-emblem"
      className={cn("size-16 text-foreground", className)}
    >
      <path
        d="M12 19L27 32L12 45"
        stroke="currentColor"
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M36 21L52 37M52 21L36 37"
        stroke="currentColor"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        d="M36 45H52"
        stroke="currentColor"
        strokeWidth="4.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

const STARTER_ICONS: Record<StarterTask["id"], typeof FileCode2> = {
  "web-app": FileCode2, "plan-idea": MessageCircle, script: FileCode2, conflicts: GitFork, "review-changes": GitPullRequest,
  "review-branch": GitPullRequest, "explore-codebase": FolderGit2, "find-bug": Bug, "first-tests": ShieldCheck, readme: FileText,
};

/** One action in the + popover. It is a plain button: the popover holds switches and lists too, so it is no menu. */
function PlusRow({ icon: Icon, label, hint, on, className, ...props }: { icon: typeof FileCode2; label: string; hint?: string; on?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-pressed={on} {...props}
      className={cn("flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left text-body outline-none hover:bg-(--control-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50", className)}>
      <Icon className={cn("size-4 shrink-0", on ? "text-foreground" : "text-muted-foreground")} aria-hidden />
      <span className="min-w-0 flex-1">{label}</span>
      {hint && <span className="font-mono text-code text-faint">{hint}</span>}
      {on && <Check className="size-3.5 shrink-0" aria-hidden />}
    </button>
  );
}

/** The dialog's unsent prompt (see `modal`). */
let dialogDraft = "";

const NO_SLASH_COMMANDS: ComposerCommandList = { commands: [], note: null };
const NEW_SESSION_APP_COMMANDS: readonly AppSlashCommandName[] = ["plan"];

async function bootstrapNewSessionSwarm(
  parsedSwarm: ParsedSwarmCommand,
  sessionId: string | undefined,
  tabId: string | undefined,
  rootDir: string | undefined,
  modelId: string,
  fromScopeKey: string,
  explicitCommand: boolean,
  options?: {
    remoteClient?: SwarmRpcClient | null;
    projectId?: string;
  },
): Promise<{ prompt: string; title: string; snapshot: SwarmSnapshot }> {
  const remoteClient = options?.remoteClient ?? null;
  const coordinatorAgent = parsedSwarm.coordinatorAgent ?? undefined;
  const coordinatorModel = parsedSwarm.coordinatorModel ?? (modelId.trim() || undefined);
  const coordinatorEffort = parsedSwarm.coordinatorEffort ?? undefined;
  const snapshot = await createSwarm(
    {
      title: deriveSwarmTitle(parsedSwarm.goal, parsedSwarm.title),
      goal: parsedSwarm.goal,
      ...(rootDir !== undefined ? { rootDir } : {}),
      ...(coordinatorAgent ? { coordinatorAgent } : {}),
      ...(coordinatorModel ? { coordinatorModel } : {}),
      ...(coordinatorEffort ? { coordinatorEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(tabId ? { tabId } : {}),
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      newTask: true,
    },
    remoteClient ?? undefined,
  );
  if (sessionId) {
    notifySwarmLaunched(snapshot, sessionId);
  }
  if (sessionId) {
    promoteSessionStickyToNewSession(fromScopeKey, sessionId, remoteClient ?? undefined);
  }
  if (explicitCommand) {
    if (sessionId) {
      commitSwarmTaskLaunchToStickyConfig(sessionId, parsedSwarm, remoteClient ?? undefined);
    }
    commitSwarmTaskLaunchToStickyConfig(fromScopeKey, parsedSwarm, remoteClient ?? undefined);
  }
  return {
    title: snapshot.title,
    snapshot,
    prompt: buildSwarmCoordinatorPrompt(parsedSwarm, {
      swarmId: snapshot.swarmId,
      tabAgent: coordinatorAgent ?? null,
      tabModel: coordinatorModel ?? null,
      tabEffort: coordinatorEffort ?? null,
      title: snapshot.title,
      rootDir: snapshot.rootDir || rootDir,
    }),
  };
}

/**
 * Slash command picker for `NewSessionView` that surfaces TerminalX's
 * applicable app commands (`/plan`, plus `/swarm` locally), saved snippets,
 * and harness commands across local, paired SSH machines, and cloud targets.
 */
function useNewSessionSlashPicker({
  enabled,
  remote = false,
  allowSwarm = !remote,
  cwd,
  remoteCommands = null,
  harness,
  draft,
  caret,
  onChange,
  field,
  onCaret,
  availableAppCommands = NEW_SESSION_APP_COMMANDS,
  onAppSlashCommand,
}: {
  enabled: boolean;
  remote?: boolean;
  allowSwarm?: boolean;
  cwd: string | null;
  remoteCommands?: ComposerCommands | null;
  harness: string | null;
  draft: string;
  caret: number;
  onChange: (text: string) => void;
  field: RefObject<HTMLTextAreaElement | null>;
  onCaret: (caret: number) => void;
  availableAppCommands?: readonly AppSlashCommandName[];
  onAppSlashCommand?: (command: AppSlashCommandName) => void;
}) {
  const token = useMemo(() => (enabled ? tokenAtCaret(draft, caret) : null), [enabled, draft, caret]);
  const isSlash = token?.kind === "slash";
  const key = isSlash && token ? JSON.stringify([remote, cwd, remoteCommands?.key ?? null, harness, "slash", token.start, token.query]) : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selection, setSelection] = useState({ key: "", row: 0 });
  const snippets = useSnippets();

  useEffect(() => {
    void loadSnippets();
  }, []);

  const commandSource = useMemo(
    () => (remote ? (remoteCommands ?? null) : cwd && harness ? localCommands(cwd, harness) : null),
    [remote, remoteCommands, cwd, harness],
  );
  const [commandList, setCommandList] = useState<ComposerCommandList>(() => commandSource?.known() ?? NO_SLASH_COMMANDS);

  useEffect(() => {
    if (!commandSource) {
      setCommandList(NO_SLASH_COMMANDS);
      return;
    }
    const known = commandSource.known();
    setCommandList(known ?? NO_SLASH_COMMANDS);
    let live = true;
    commandSource
      .load()
      .then((list) => {
        if (live) setCommandList(list && Array.isArray(list.commands) ? list : NO_SLASH_COMMANDS);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [commandSource]);

  const marketplacePlugins = useMarketplacePlugins();
  const pluginCommands = useActivePluginSlashCommands(marketplacePlugins);
  const commands = commandList?.commands ?? [];
  const open = enabled && isSlash && key !== null && key !== dismissed;

  const items: PickerItem[] = useMemo(() => {
    if (!open || !token || token.kind !== "slash") return [];
    return buildSlashPickerItems({
      harness: harness ?? "claude",
      query: token.query,
      commands,
      snippets,
      pluginCommands,
      includeAppCommands: availableAppCommands.length > 0,
      availableAppCommands,
      includeSwarmCommand: allowSwarm,
    });
  }, [open, token, harness, commands, snippets, pluginCommands, availableAppCommands, allowSwarm]);

  const highlighted = selection.key === key ? Math.min(selection.row, Math.max(items.length - 1, 0)) : 0;
  const highlight = (row: number) => setSelection({ key: key ?? "", row });

  const pick = (item: PickerItem) => {
    if (!token || token.kind !== "slash") return;
    if (onAppSlashCommand && availableAppCommands.includes(item.id as AppSlashCommandName)) {
      onAppSlashCommand(item.id as AppSlashCommandName);
      const next = draft.slice(0, token.start) + draft.slice(caret);
      onChange(next);
      const pos = token.start;
      onCaret(pos);
      requestAnimationFrame(() => {
        if (!field.current || field.current.value !== next) return;
        field.current.focus({ preventScroll: true });
        field.current.setSelectionRange(pos, pos);
      });
      return;
    }
    let replacement: string;
    if (item.id.startsWith(SNIPPET_PREFIX)) {
      const found = snippets.find((s) => `${SNIPPET_PREFIX}${s.id}` === item.id);
      if (!found) return;
      replacement = found.body;
    } else {
      replacement = `/${item.id} `;
    }
    const next = draft.slice(0, token.start) + replacement + draft.slice(caret);
    onChange(next);
    const pos = token.start + replacement.length;
    onCaret(pos);
    requestAnimationFrame(() => {
      if (!field.current || field.current.value !== next) return;
      field.current.focus({ preventScroll: true });
      field.current.setSelectionRange(pos, pos);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(key);
      return true;
    }
    if (!items.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlight((highlighted + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      pick(items[highlighted]);
      return true;
    }
    return false;
  };

  const startSlash = () => {
    const next = draft.startsWith("/") ? draft : `/${draft}`;
    const spaceAt = next.indexOf(" ");
    const pos = draft.startsWith("/") ? (spaceAt === -1 ? next.length : spaceAt) : 1;
    onChange(next);
    setDismissed(null);
    onCaret(pos);
    requestAnimationFrame(() => {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(pos, pos);
    });
  };

  // Names a leading `/name ` turns into a chip for, with where each comes from.
  const chipSources = useMemo(() => {
    const sources = new Map<string, SlashIconSource>();
    for (const name of ALL_PLUGIN_COMMAND_NAMES) sources.set(name, "plugin");
    for (const cmd of commands) sources.set(cmd.name, cmd.source);
    for (const cmd of pluginCommands) sources.set(cmd.name, "plugin");
    for (const name of availableAppCommands) sources.set(name, "app");
    if (allowSwarm) sources.set(SWARM_SLASH_COMMAND.name, "app");
    return sources;
  }, [commands, pluginCommands, availableAppCommands, allowSwarm]);

  return {
    open,
    isSlash,
    startSlash,
    chipSources,
    onKeyDown,
    menu:
      open && token && key ? (
        <CaretPopover
          field={field}
          index={token.start}
          anchorKey={JSON.stringify([remote, cwd, "slash", token.start])}
          label="Commands"
          onDismiss={() => setDismissed(key)}
          testId="new-session-picker-popover"
        >
          <PickerMenu
            embedded
            items={items}
            highlighted={highlighted}
            onPick={pick}
            onHover={highlight}
            highlight={token.kind === "slash" ? token.query : undefined}
            title="Commands"
            empty="No matching command"
            note={commandList.note}
          />
        </CaretPopover>
      ) : null,
  };
}

/** The modes in which an agent asks before it does something (`ASKING_MODES` in outside_code.rs). */
const ASKING_MODES = ["plan", FIRST_RUN_PERMISSION_MODE];

/** The runtime starts a fork's code in a mode that asks. The person saw here whose code it is and picked another: that holds. If it cannot be set, the agent asks. */
async function keepPickedMode(session: SessionEntry, picked: string) {
  const tab = session.tabs[0];
  if (!tab || tab.permissionMode === picked) return;
  await agentApi.setPermissionMode(session.id, tab.id, picked).then(() => { tab.permissionMode = picked; }).catch((cause) => console.error("the picked mode was not set, so the agent asks", cause));
}

/**
 * Where a session is born. The box sits at the bottom, where the composer
 * will be once the session exists, so the first prompt and every follow-up
 * are typed in the same place.
 *
 * With `quick` it starts a quick chat instead: no project is chosen or
 * needed, so the project picker and the worktree options are not offered, and
 * the session runs in a scratch folder of its own unless the reader picks a
 * folder. `compact` is the same form in a small window.
 */
export function NewSessionView({
  onCreated,
  useWorktree: controlledUseWorktree,
  onUseWorktreeChange,
  quick: quickOverride,
  compact = false,
  modal = false,
  onOpenSettings,
  externalError,
  desk,
}: {
  /** `files`: attached files besides images (PRO-290), passed only when there are any, to be stored once the session exists. */
  onCreated?: (sessionId: string, tabId: string, firstPrompt: string, images: ImageInput[], files?: FileInput[]) => void;
  useWorktree?: boolean;
  onUseWorktreeChange?: (value: boolean) => void;
  /** Start a quick chat: a session with no project. */
  quick?: boolean;
  /** Laid out for a narrow window. */
  compact?: boolean;
  /** Drawn in a dialog over a session: the card alone. */
  modal?: boolean;
  /** Optional shortcut into Settings (e.g. from the Home screen's `+` menu). */
  onOpenSettings?: (tab?: "agents" | "shortcuts") => void;
  /** Optional host-level error banner (e.g. invalid folder drop on Home). */
  externalError?: string | null;
  /**
   * Home's page above the composer, given the greeting to show while it is calm. It scrolls by itself and the composer
   * stands under it, so that nothing it loads ever moves the box somebody types in. Keep the function the same between
   * renders: the page is drawn anew when it changes, and not for each letter typed.
   */
  desk?: (greeting: import("react").ReactNode, box: DeskBox) => import("react").ReactNode;
}) {
  const store = useSessionStore();
  const quick = quickOverride ?? false;
  const projectless = quick || (quickOverride === undefined && store.newSessionChat);
  const defaultFolder = quick ? "Scratch folder" : "Chats folder";
  const prefs = usePrefs();
  // In the dialog, an unsent prompt outlives a stray Escape or click outside: it is there again when the dialog reopens.
  const [text, setText] = useState(() => (modal ? dialogDraft : ""));
  useEffect(() => {
    if (modal) dialogDraft = text;
  }, [modal, text]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The page was opened to start a team, and where it runs now has none. */
  const [teamWanted, setTeamWanted] = useState(false);
  const [swarmError, setSwarmError] = useState<"empty" | "invalid_workers" | null>(null);
  useEffect(() => {
    preloadChatChunks();
  }, []);
  /** The organization whose running limit refused the last cloud start, to offer stopping a workspace. */
  const [limitOrg, setLimitOrg] = useState<string | null>(null);
  /** The organization the last cloud start's error is about, so a missing login opens that organization's page. */
  const [errorOrg, setErrorOrg] = useState<string | null>(null);
  // A create refused because new machines are paused on these connected providers (PRO-372): a manager allows them here.
  const [pausedFor, setPausedFor] = useState<CloudProviderSummary[] | null>(null);
  const [status, setStatus] = useState<WorkStatus | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [localUseWorktree, setLocalUseWorktree] = useState(prefs.useWorktree);
  const ref = useRef<HTMLTextAreaElement>(null);
  const textProps = usePromptTextProps();
  const setUseWorktree = onUseWorktreeChange ?? setLocalUseWorktree;
  // A cloud project's `+` (PRO-23): the same form, run in the organization's cloud. A projectless chat is local.
  const cloudDraft = useCloudDraft();
  // A machine chosen in "Where it runs" (PRO-348): the same form, run on that machine.
  const localWanted = store.newSessionPreset?.projectPath ?? store.selectedProject ?? prefs.lastProject;
  const machineDraft = useMachineDraft(store.harnesses, store.projects.find((p) => p.path === localWanted)?.name ?? null);
  const machine = projectless ? null : machineDraft;
  const cloud = projectless || machine ? null : cloudDraft;
  const [addingMachine, setAddingMachine] = useState(false);
  /** The branch a machine session's worktree is cut from; null is its project's default. */
  const [machineBase, setMachineBase] = useState<string | null>(null);
  /** User override for "Work on a copy" on a paired machine; null follows the machine draft default. */
  const [machineUseWorktree, setMachineUseWorktree] = useState<boolean | null>(null);
  /** The branch a cloud VM session's worktree is cut from; null is the repo's default. */
  const [cloudBase, setCloudBase] = useState<string | null>(null);
  const [cloudDefaultBranch, setCloudDefaultBranch] = useState<string | null>(null);
  /** The create's idempotency id, kept across a Create pressed again after a lost answer. */
  const [machineAttempt] = useState(() => new CreateAttempt(() => crypto.randomUUID()));
  const machineKey = machine ? `${machine.machineId}:${machine.project?.projectId ?? ""}` : null;
  useEffect(() => {
    // Another machine or project, or This Mac again: nothing of the last one carries over.
    setMachineBase(null);
    setMachineUseWorktree(null);
    machineAttempt.reset();
  }, [machineKey, machine?.useWorktree, machineAttempt]);
  const cloudProjectKey = cloud?.project?.key ?? null;
  // An issue's start or a handoff opened the form on a machine with something in it: taken once.
  const seed = useNewSessionSeed();
  const pendingPrompt = store.newSessionPrompt ?? null;
  const [issueSource, setIssueSource] = useState<string | null>(null);
  /** A folder the chat runs in instead of its default directory; it does not become a project. */
  const [quickCwd, setQuickCwd] = useState<string | null>(null);
  const folderMenu = useRowMenu();
  const cloudChoices = useCloudProjectChoices();
  // Opens on a click (also one sent through the accessibility tree), not only on pointerdown or Enter.
  const [projectQuery, setProjectQuery] = useState("");
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const projectMenuContentRef = useRef<HTMLDivElement>(null);
  const projectFocusTimerRef = useRef<number | null>(null);
  const projectMenu = useRowMenu({
    onOpenChange: (open) => {
      setProjectQuery("");
      if (projectFocusTimerRef.current !== null) {
        window.clearTimeout(projectFocusTimerRef.current);
        projectFocusTimerRef.current = null;
      }
      if (open) {
        projectFocusTimerRef.current = window.setTimeout(() => {
          projectFocusTimerRef.current = null;
          projectSearchRef.current?.focus();
        }, 0);
      }
    },
  });
  useEffect(() => () => {
    if (projectFocusTimerRef.current !== null) window.clearTimeout(projectFocusTimerRef.current);
  }, []);
  const sortedLocalProjects = useMemo(
    () => [...store.projects].sort((a, b) => compareProjectNames(a.name, b.name, a.path, b.path)),
    [store.projects],
  );
  const sortedCloudChoices = useMemo(
    () =>
      cloudChoices.map((section) => ({
        ...section,
        projects: [...section.projects].sort((a, b) => compareProjectNames(a.fullName, b.fullName, a.key, b.key)),
      })),
    [cloudChoices],
  );
  const trimmedProjectQuery = projectQuery.trim().toLocaleLowerCase();
  const filteredLocalProjects = useMemo(
    () =>
      trimmedProjectQuery
        ? sortedLocalProjects.filter((p) => `${p.name} ${p.path}`.toLocaleLowerCase().includes(trimmedProjectQuery))
        : sortedLocalProjects,
    [sortedLocalProjects, trimmedProjectQuery],
  );
  const filteredCloudChoices = useMemo(
    () =>
      trimmedProjectQuery
        ? sortedCloudChoices
            .map((section) => ({
              ...section,
              projects: section.projects.filter((choice) =>
                `${choice.fullName} ${choice.identity} ${section.orgName}`.toLocaleLowerCase().includes(trimmedProjectQuery),
              ),
            }))
            .filter((section) => section.projects.length > 0)
        : sortedCloudChoices,
    [sortedCloudChoices, trimmedProjectQuery],
  );
  const selectLocalProject = (path: string) => {
    clearNewSessionPreset();
    setPrefs({ lastProject: path });
    selectProjectInSidebar(path);
    void selectProject(path);
  };
  const keepProjectSearchFocus = (event: ReactPointerEvent) => keepSearchFocus(event, projectQuery, projectSearchRef);
  /**
   * A create whose outcome is not known (the server stopped answering): the
   * next Create resends this exact request, so its key cannot make a second
   * workspace (PRO-409).
   */
  const unsettledCreate = useRef<PreparedCreate | null>(null);
  /** The workspace Create just made: the form stays busy until its first session opens or its start fails. */
  const [launching, setLaunching] = useState<{ orgId: string; workspaceId: string; projectKey: string } | null>(null);
  const launchSeen = useRef(false);
  const catalog = useCloudCatalog();
  const [starting, setStarting] = useState<string | null>(null);
  /** This form is still there: a session that took minutes to start does not pull back someone who left. */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  /** The stopped workspace this session waits for, and how to stop waiting. */
  const [resuming, setResuming] = useState<{ orgId: string; workspaceId: string; askedAt: number; stop: AbortController } | null>(null);
  /** An existing branch, not open anywhere, to check out in the session's worktree. */
  const [checkoutBranch, setCheckoutBranch] = useState<string | null>(null);
  /** The issue the session starts from: its prompt, branch name and link. */
  const [issue, setIssue] = useState<Issue | null>(null);
  const [pullRequest, setPullRequest] = useState<PullRequest | null>(null);
  const [startFromOpen, setStartFromOpen] = useState(!!store.startFromRequest);
  /** The list Start from opens on: pull requests, or issues from the header's Issue chip. */
  const [startFromTab, setStartFromTab] = useState<StartFromTab>("prs");
  const openStartFrom = (tab: StartFromTab) => { setStartFromTab(tab); setStartFromOpen(true); };
  useEffect(() => { if (store.startFromRequest) openStartFrom("prs"); }, [store.startFromRequest]);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [aiEditorOpen, setAiEditorOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  /** An Orchestrate start that failed and came back: the next Create orchestrates again unless its chip is removed. */
  const [orchestrateAgain, setOrchestrateAgain] = useState(false);

  const preset = store.newSessionPreset;
  // The rail is what the reader last pointed at, so it beats the project they
  // happened to start a session in some other day; a preset beats both.
  const wanted = preset?.projectPath ?? store.selectedProject ?? prefs.lastProject;
  const project = projectless ? null : (store.projects.find((p) => p.path === wanted) ?? (preset ? null : store.projects[0]) ?? null);
  // A projectless chat cuts no worktree, whatever the folder it is pointed at.
  const isGit = projectless ? false : machine ? machine.project?.kind !== "folder" : cloud ? true : project?.kind !== "folder";
  // On a machine a session defaults to a new worktree unless a fresh transfer preserved uncommitted edits in place, and the user may toggle it.
  const useWorktree = isGit && (
    machine
      ? (machineUseWorktree ?? (machine.useWorktree !== false))
      : (!!pullRequest || !!preset?.fromBranch || (controlledUseWorktree ?? localUseWorktree))
  );
  const defaultCloudPlan = cloud?.project && cloud.mayStart ? planCloudStart(cloud.project) : null;
  const [placementChoice, setPlacementChoice] = useState<PlacementChoice | null>(null);
  const [visibility, setVisibility] = useState<{ orgId: string; mode: CloudCreatePlacement["accessMode"] } | null>(null);
  const { status: account } = useAccount();
  const accessMode = visibility && visibility.orgId === cloud?.project?.orgId ? visibility.mode : "private";
  const [idleChoice, setIdleChoice] = useState<number | null>(null);
  const privacy = useDataPrivacy();
  const selectedProvider = privacy.ready && !privacy.enabled && placementChoice?.orgId === cloud?.project?.orgId
    && placementChoice && sessionPlacementReady(account, placementChoice.orgId) ? placementChoice.provider : null;
  const cloudModelClient = useCloudModelClient(!selectedProvider && defaultCloudPlan?.kind === "reuse" && cloud?.mayStart
    ? { orgId: defaultCloudPlan.node.item.workspace.orgId, workspaceId: defaultCloudPlan.node.item.workspace.id } : null);
  const cloudRuntime = useRuntimeModels(cloudModelClient);
  // A machine's agents, models and efforts are its own.
  const modelClient = machine ? machine.client : cloudModelClient;
  const remote = !!cloud || !!machine;
  const remoteSwarmClient = remote && modelClient?.hasCapability("swarm/1") ? modelClient : null;
  const swarmAllowed = !remote || !!remoteSwarmClient;
  const swarmProjectPath = projectless ? quickCwd : (preset?.projectPath ?? project?.path ?? null);
  const swarmScopeKey = newSessionSwarmScopeKey({
    projectPath: swarmProjectPath,
    cloudWorkspaceKey: cloud?.project?.key ?? null,
    machineId: machine?.machineId ?? null,
    quick,
  });
  const orchestratorSettings = useCachedOrchestratorSettings(!remote && !projectless);
  const stickyRemoteTarget = useMemo(
    () => (remote ? { client: modelClient ?? null, remote: true } : undefined),
    [remote, modelClient],
  );
  const stickySwarm = useSyncedSwarmStickyConfig(swarmScopeKey, stickyRemoteTarget);
  const effectiveSwarm = useMemo(
    () =>
      resolveEffectiveSwarmConfig({
        global: orchestratorSettings,
        projectPath: projectless || remote ? null : (project?.path ?? preset?.projectPath ?? null),
        session: stickySwarm,
      }),
    [orchestratorSettings, projectless, remote, project?.path, preset?.projectPath, stickySwarm],
  );
  const readiness = useAgentReadinessList(store.harnesses, !remote);
  // Fresh local probes take precedence over discovery cached before an install or removal.
  // Cloud VMs only offer agents installed in that VM (from `runtime.agents`, or stock cloud agents before launch).
  const harnesses = machine
    ? machine.harnesses
    : cloud
      ? cloudInstalledHarnesses(store.harnesses, cloudRuntime?.agents)
      : store.harnesses.map((item) => {
        const state = readiness.values?.[item.id]?.state;
        return state && state !== "unknown" ? { ...item, available: state !== "missing" } : item;
      });
  const setupCommand = !projectless && !remote ? setupScriptSummary(project?.scripts?.setup) : null;
  // A project's own default account comes first (#980); a chat has none.
  const savedSelection = useSessionAgent(harnesses, !remote, modelClient, undefined, remote ? undefined : readiness.values, projectless || remote ? null : project?.path ?? null);
  // A fork's code starts in a mode that asks, whatever was picked last; another mode is for this start alone, not kept.
  const outsideCode = pullRequest?.headRepository ?? null;
  const [outsideMode, setOutsideMode] = useState<string | null>(null);
  useEffect(() => setOutsideMode(null), [pullRequest?.url]);
  const agentSelection = outsideCode
    ? { ...savedSelection, mode: outsideMode ?? (ASKING_MODES.includes(savedSelection.mode) ? savedSelection.mode : FIRST_RUN_PERMISSION_MODE), selectMode: (id: string) => chooseMode(savedSelection.harness?.id ?? "", id, setOutsideMode) }
    : savedSelection;
  const { harness, modelId, effort, mode, accountId } = agentSelection;
  const placement = useCloudPlacement({
    sections: projectless ? [] : cloudChoices,
    cloudProject: cloud?.project ?? null,
    localPath: project?.path ?? null,
    agent: harness?.id ?? null,
    selection: placementChoice,
    defaultCreate: defaultCloudPlan?.kind === "create",
    idleChoice,
  });
  const cloudPlan = placement.startsNew ? { kind: "create" as const } : defaultCloudPlan;
  const cloudReuseWorkspaceId = cloudPlan?.kind === "reuse" ? cloudPlan.node.item.workspace.id : null;
  useEffect(() => {
    setCloudBase(null);
    setCloudDefaultBranch(null);
  }, [cloudProjectKey, cloudReuseWorkspaceId]);
  const cloudFallbackBranch = cloudPlan?.kind === "reuse"
    ? (cloudDefaultBranch?.trim()
      || cloudPlan.node.item.workspace.repositories?.find((r) => r.targetDirectory === cloudPlan.repository?.directory)?.ref?.trim()
      || "main")
    : "main";
  // A reused or woken workspace keeps its own idle window.
  const legacyIdleOptions = useCloudIdleOptions(!placement.readyHere && cloudPlan?.kind === "create" ? cloud?.project?.orgId ?? null : null);
  const idleOptions = placement.startsNew ? placement.idleOptions : legacyIdleOptions;
  const idleMinutes = placement.startsNew ? placement.idleMinutes
    : idleOptions ? initialIdleSuspend(idleOptions.choices, idleOptions.defaultMinutes, idleChoice) : null;
  // Only with several accounts does a start name one; with one, the request is as it always was.
  const onAccount = accountId ? { account: accountId } : {};
  // Subscribe to a paired machine's per-project Autopilot settings only when targeting a machine.
  const subscribeMachineAutopilot = useCallback(
    (listener: () => void) => {
      if (!machine) return () => {};
      try {
        return subscribeMachineAutomations(listener);
      } catch {
        return subscribeMachinePipelines(listener);
      }
    },
    [!!machine], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const machineAutomations = useSyncExternalStore(
    subscribeMachineAutopilot,
    () => (machine ? getMachineAutomations() : null),
    () => (machine ? getMachineAutomations() : null),
  );
  const machinePipeline = machine?.project
    ? pipelineSettings({ issuePipeline: machineAutomations?.machines[machine.machineId]?.autopilot[machine.project.projectId] ?? null })
    : pipelineSettings(null);
  const pipelineUnavailable = projectless
    ? "Attach a Git project to automate this session."
    : machine && !machine.project
      ? "Choose a project to automate this session."
      : machine && !machine.client
        ? "Connect to the machine to automate this session."
        : machine && machine.client && !machine.client.hasCapability("pipeline/1")
          ? "Update TerminalX on this machine to use Auto PR."
          : !isGit || (!useWorktree && !preset?.cwd)
            ? "Start on a worktree branch to automate this session."
            : cloudPlan?.kind === "create"
              ? "The first cloud session starts on the base branch. Automate a worktree session after the VM starts."
              : undefined;
  const pipelineLaunch = usePipelineLaunch(
    machine
      ? (machine.project ? machineProjectKey(machine.machineId, machine.project.projectId) : null)
      : cloud?.project?.key ?? project?.path ?? null,
    machine
      ? machinePipeline
      : cloud?.project
        ? cloudPipelineSettings(cloud.project.key)
        : pipelineSettings(project),
    pipelineUnavailable,
    cloud ? "Cloud VMs require a person to merge." : undefined,
    // A picked issue makes this a session started from an issue: switches nobody touched follow it.
    // On by default only where the session's chat has the menu to see it and turn it off.
    issue ? "issue" : (cloud || machine) ? "unattended" : outsideCode ? "outside" : "session",
  );
  // Orchestrate (PRO-337): a session of a local git project can lead a run; a cloud draft, a chat or the compact window cannot.
  const orchestrateShown = useOrchestrateOffered({ local: !projectless && !remote && !!project, git: isGit, cloud: remote, quick: projectless, compact });
  // A cloud session runs the agent installed on the workspace, not on this computer.
  const available = remote ? !!harness : (harness?.available ?? false);
  // Claude Code takes seconds to come up. Where the session will run in a folder that is there already, one gets ready
  // while the first message is typed; a new worktree's folder is not there yet, so its agent starts with it.
  const standby = useClaudeStandbyPrewarm({
    enabled: !remote && !projectless && !busy && harness?.id === "claude" && available && (!!preset?.cwd || !useWorktree),
    draft: text,
    cwd: preset?.cwd ?? project?.path ?? null,
    model: modelId,
    permissionMode: mode,
    effort,
    accountKey: accountId ?? null,
  });
  // The chosen agent's login on the machine, when it says (PRO-350); a definite "signed out" holds Create back.
  const machineSignIn = machine ? agentSignIn(machine.agents, harness?.id) : null;
  const workspace = preset?.cwd ? (store.workspaces[preset.projectPath] ?? []).find((w) => w.path === preset.cwd) ?? null : null;
  // Setup belongs to the agent the person picks (#1064): one notice, for one agent, only when this Mac
  // knows it is missing or signed out. The first check under way (no answer yet) or an unverified login
  // shows nothing; a re-check keeps the last answer, so the notice and its open card stay put.
  const [setupPick, setSetupPick] = useState<string | null>(null);
  const needsSetup = (id: string) => {
    const state = readiness.values?.[id]?.state;
    return state === "missing" || state === "signed_out";
  };
  const setupTarget = remote ? null
    : store.harnesses.find((item) => item.id === setupPick && needsSetup(item.id))
      ?? (harness ? (needsSetup(harness.id) ? harness : null)
      // Nothing can start: the agent last used, else the first, once a check has answered.
      : store.harnesses.find((item) => item.id === prefs.lastAgent && needsSetup(item.id)) ?? store.harnesses.find((item) => needsSetup(item.id)) ?? null);
  // The agent picked for setup is ready now: it is the one the chat starts with.
  const pickedReady = !!setupPick && readiness.values?.[setupPick]?.state === "ready";
  useEffect(() => {
    if (!pickedReady || !setupPick) return;
    agentSelection.selectHarness(setupPick);
    setSetupPick(null);
  }, [pickedReady, setupPick]); // eslint-disable-line react-hooks/exhaustive-deps
  // Picking an agent that can start drops the setup pick: a later sign-in elsewhere never overrides that choice.
  const menuSelection = setupPick ? { ...agentSelection, selectHarness: (id: string) => { setSetupPick(null); agentSelection.selectHarness(id); } } : agentSelection;
  const [vendorCloudRun, setVendorCloudRun] = useState(false);
  const cloudWorkspaceIdKey =
    defaultCloudPlan && defaultCloudPlan.kind !== "create"
      ? cloudWorkspaceKey(defaultCloudPlan.node.item.workspace.orgId, defaultCloudPlan.node.item.workspace.id)
      : null;
  const cloudRuntimeAgents = cloudRuntime?.agents ?? rememberedRuntimeReading(cloudWorkspaceIdKey)?.agents ?? null;
  const vendorCloudAllowed =
    !projectless &&
    !!harness &&
    available &&
    (machine
      ? runtimeSupportsVendorCloud(machine.agents, harness.id)
      : cloud
        ? cloudPlan?.kind !== "create" && runtimeSupportsVendorCloud(cloudRuntimeAgents, harness.id)
        : vendorCloudSupportedOnHost());
  const vendorCloudChoice = vendorCloudAllowed ? cloudHarnessForLocal(harness.id) : null;
  const vendorCloudActive = vendorCloudRun && !!vendorCloudChoice;
  useEffect(() => {
    if (!vendorCloudChoice && vendorCloudRun) setVendorCloudRun(false);
  }, [vendorCloudChoice, vendorCloudRun]);

  useEffect(() => {
    let cancelled = false;
    const at = preset?.cwd ?? project?.path;
    // Never a local path for a cloud or machine draft.
    if (!at || !isGit || cloud || machine) return setStatus(null);
    const cached = peekWorkStatus(at);
    if (cached) setStatus(cached);
    fetchWorkStatus(at).then((s) => !cancelled && setStatus(s)).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project, preset, isGit, cloud, !!machine]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false;
    if (!project || preset?.cwd || !useWorktree || cloud || machine) {
      setWorkspaceName(null);
      return;
    }
    setWorkspaceName(null);
    api
      .previewWorkspaceName(project.path)
      .then((name) => !cancelled && setWorkspaceName(name))
      .catch((cause) => !cancelled && setError(errorMessage(cause)));
    return () => {
      cancelled = true;
    };
  }, [project?.path, preset?.cwd, useWorktree, !!cloud, !!machine]); // eslint-disable-line react-hooks/exhaustive-deps

  /** An issue names the branch after itself, as a session started from the Issues list does. */
  const pickIssue = (picked: Issue) => {
    setIssue(picked);
    setPullRequest(null);
    if (!project || preset?.cwd || !useWorktree) return;
    api
      .previewWorkspaceName(project.path, issueWorktreeName(picked.identifier, picked.title))
      .then(setWorkspaceName)
      .catch((cause) => setError(errorMessage(cause)));
  };
  const clearIssue = () => {
    setIssue(null);
    if (!project || preset?.cwd || !useWorktree) return;
    api.previewWorkspaceName(project.path).then(setWorkspaceName).catch(() => {});
  };
  // Another project's issue means nothing here.
  useEffect(() => {
    setIssue(null);
    setCheckoutBranch(null);
    setPullRequest(null);
    setIssueSource(null);
    setOrchestrateAgain(false);
  }, [project?.path, !!cloud, projectless]); // eslint-disable-line react-hooks/exhaustive-deps
  // A branch or pull request of this Mac's checkout means nothing on a machine; an issue goes along.
  useEffect(() => {
    if (!machine) return;
    setCheckoutBranch(null);
    setPullRequest(null);
  }, [!!machine]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!seed || !machine) return;
    takeNewSessionSeed(seed);
    if (seed.prompt) setText(seed.prompt);
    setIssue(seed.issue);
    setIssueSource(seed.issueProjectPath);
  }, [seed, !!machine]); // eslint-disable-line react-hooks/exhaustive-deps

  // One-shot prompt handoff (e.g. Automations "Create with Prompt" / "Set up in chat"):
  // pre-seed the composer once, place the caret at the end, and focus the textarea.
  useEffect(() => {
    if (!pendingPrompt) return;
    takeNewSessionPrompt?.(pendingPrompt.nonce);
    // "New team" turns Team mode on over what is in the box already, and types no command where there are no teams.
    setTeamWanted(!!pendingPrompt.team);
    const next = !pendingPrompt.team ? pendingPrompt.text : !swarmAllowed || parseSwarmCommand(text) !== null ? text : toggleSwarmSlashPrefix(text);
    setText(next);
    const end = next.length;
    // A prompt with a part left to fill in, <like this>, arrives with that part selected.
    const blank = pendingPrompt.team ? null : /<[^<>\n]+>/.exec(next);
    setCaret(blank ? blank.index + blank[0].length : end);
    const focusComposer = () => {
      const field = ref.current;
      if (!field) return;
      field.focus();
      if (blank) field.setSelectionRange(blank.index, blank.index + blank[0].length);
      else field.setSelectionRange(end, end);
    };
    focusComposer();
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(focusComposer) : null;
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    };
  }, [pendingPrompt]);

  const pickBranch = (next: BranchTarget) => {
    if (!project) return;
    setPullRequest(null);
    setCheckoutBranch(next.kind === "existing" ? next.branch : null);
    if (next.kind === "open" && next.cwd !== project.path) return startSessionIn(project.path, next.cwd);
    // Opening the project afresh leaves Home for the New session page, whose form does not have what was picked here:
    // done only to take back a folder or a base branch this form was opened with.
    const fromBranch = next.kind === "new" ? preset?.fromBranch : undefined;
    if (preset?.cwd || preset?.fromBranch !== fromBranch) startSessionIn(project.path, null, fromBranch);
    setUseWorktree(next.kind !== "open");
  };

  const pickPr = (pr: PullRequest) => {
    clearNewSessionPreset();
    setCheckoutBranch(null);
    setIssue(null);
    setUseWorktree(true);
    setPullRequest(pr);
  };
  const prMention = usePrMention(!remote && !projectless && isGit && !busy ? project?.path ?? null : null, text, caret, setText, ref, setCaret, { floating: true });
  // `/` commands, `@` files (local or remote project), and `;` snippets reuse PickerMenu across local, paired machines, and cloud (PRO-208).
  const pickerCwd = !remote && !busy ? (projectless ? quickCwd : preset?.cwd ?? project?.path ?? null) : null;
  const machineFilesClient = useMemo(
    () => (machine?.client && machine.project && typeof machine.client.forProject === "function" ? machine.client.forProject(machine.project.projectId) : null),
    [machine?.client, machine?.project?.projectId],
  );
  const remoteFiles = useMemo<ComposerFiles | null>(() => {
    if (busy) return null;
    if (machine && machineFilesClient && machine.project) {
      return remoteProjectFiles({ key: `machine:${machine.machineId}:${machine.project.projectId}`, client: machineFilesClient });
    }
    if (cloud?.project && cloudModelClient) {
      return remoteProjectFiles({ key: `cloud:${cloud.project.key}`, client: cloudModelClient });
    }
    return null;
  }, [busy, machine, machineFilesClient, cloud?.project?.key, cloudModelClient]);
  const remoteCommands = useMemo<ComposerCommands | null>(() => {
    if (!remote || busy || !harness?.id) return null;
    const rpc = machine ? (machineFilesClient ?? machine.client ?? null) : cloudModelClient;
    if (!rpc || rpc.connection?.state !== "connected" || !rpc.hasCapability("composer/1")) return null;
    const scopeKey = machine?.project
      ? `machine:${machine.machineId}:${machine.project.projectId}:${harness.id}`
      : cloud?.project
        ? `cloud:${cloud.project.key}:${harness.id}`
        : null;
    if (!scopeKey) return null;
    return {
      key: scopeKey,
      known: () => null,
      load: async () => {
        try {
          const result = await rpc.call<{ commands?: unknown; restricted?: unknown }>("session.commands", { harness: harness.id });
          const raw = Array.isArray(result?.commands) ? result.commands : [];
          const commands: SlashCommand[] = [];
          for (const entry of raw) {
            const cmd = entry as Partial<SlashCommand> | null;
            if (!cmd || typeof cmd.name !== "string" || !cmd.name) continue;
            commands.push({
              name: cmd.name,
              description: typeof cmd.description === "string" ? cmd.description : "",
              argumentHint: typeof cmd.argumentHint === "string" ? cmd.argumentHint : undefined,
              source: cmd.source === "plugin" || cmd.source === "user" || cmd.source === "skill" ? cmd.source : "builtin",
            });
          }
          return { commands, note: result?.restricted === true ? COMMANDS_RESTRICTED_NOTE : null };
        } catch {
          return NO_SLASH_COMMANDS;
        }
      },
    };
  }, [remote, busy, harness?.id, machine, machineFilesClient, cloud?.project?.key, cloudModelClient]);
  const machineAttachAllowed = !!machine && !!machine.client && machine.client.hasCapability("composer/3");
  const machineAttachAnyFile = machineAttachAllowed && !!machine?.client?.hasCapability("composer/4");
  const cloudReuseConnected = cloudPlan?.kind === "reuse" && cloudModelClient?.connection.state === "connected";
  const cloudAttachAllowed = !!cloud && (
    cloudPlan?.kind === "wake" ||
    (cloudPlan?.kind === "reuse" && (!cloudReuseConnected || !!cloudModelClient?.hasCapability("composer/3")))
  );
  const cloudAttachAnyFile = !!cloud && (
    cloudPlan?.kind === "wake" ||
    (cloudPlan?.kind === "reuse" && (!cloudReuseConnected || !!cloudModelClient?.hasCapability("composer/4")))
  );
  const attachAllowed = !remote || machineAttachAllowed || cloudAttachAllowed;
  const attachAnyFile = !remote || machineAttachAnyFile || cloudAttachAnyFile;
  const attachDisabledReason = !remote
    ? null
    : machine
      ? !machine.client
        ? `Connect to ${machine.name} before attaching files or images.`
        : !machine.client.hasCapability("composer/3")
          ? `${machine.name} runs an older TerminalX that does not support attachments. Update it to attach files or images.`
          : null
      : cloudPlan?.kind === "create" || !cloudPlan
        ? "Attachments can be added once the new cloud VM starts."
        : cloudReuseConnected && !cloudModelClient?.hasCapability("composer/3")
          ? "This cloud VM runs an older TerminalX that does not support attachments. Update it to attach files or images."
          : null;
  const attach = useAttachments({
    textareaRef: ref,
    draft: text,
    onDraftChange: setText,
    mentionFiles: !remote,
    anyFile: attachAnyFile,
    disabledReason: attachDisabledReason,
  });
  // Drop queued or refused attachments that the newly chosen target cannot accept so Create is never silently blocked.
  useEffect(() => {
    if (!attachAllowed && attach.attachments.length > 0) {
      attach.clear();
    } else if (attachAllowed && !attachAnyFile && attach.files.length > 0) {
      for (const item of attach.attachments) {
        if (item.file) attach.remove(item.id);
      }
    }
  }, [attachAllowed, attachAnyFile, attach]);
  // Refused chips are never sent, and alone make no prompt.
  const hasImages = attach.images.length + attach.files.length > 0;
  const currentSwarmProblem = swarmError ? swarmCommandProblem(text, hasImages) : null;
  const starterRafRef = useRef<number | null>(null);
  const cancelStarterSelection = () => {
    if (starterRafRef.current !== null) {
      cancelAnimationFrame(starterRafRef.current);
      starterRafRef.current = null;
    }
  };
  useEffect(() => cancelStarterSelection, []);
  const updateText = (next: string) => {
    cancelStarterSelection();
    setText(next);
    if (swarmError && !swarmCommandProblem(next, hasImages)) setSwarmError(null);
  };
  const slashPicker = useNewSessionSlashPicker({
    enabled: !busy,
    remote,
    allowSwarm: swarmAllowed,
    cwd: pickerCwd,
    remoteCommands,
    harness: harness?.id ?? null,
    draft: text,
    caret,
    onChange: updateText,
    field: ref,
    onCaret: setCaret,
    availableAppCommands: NEW_SESSION_APP_COMMANDS,
    onAppSlashCommand: (command) => {
      if (command === "plan") menuSelection.selectMode("plan");
    },
  });
  const chipNames = useMemo(() => new Set(slashPicker.chipSources.keys()), [slashPicker.chipSources]);
  const commandChip = useCommandChip({
    field: ref,
    draft: text,
    known: chipNames,
    sourceOf: (name) => slashPicker.chipSources.get(name) ?? slashPicker.chipSources.get(name.toLowerCase()),
    onDraftChange: updateText,
    onCaret: setCaret,
  });
  const picker = useNewSessionPicker({
    enabled: !busy,
    cwd: pickerCwd,
    remoteFiles,
    harness: harness?.id ?? null,
    draft: text,
    caret: slashPicker.isSlash ? 0 : caret,
    onChange: updateText,
    field: ref,
    onCaret: setCaret,
  });
  /** What Start from picked, shown as a chip in the header; `clear` goes back to a new branch. */
  const picked = pullRequest
    ? { testId: "picked-pr", icon: <GitPullRequest className="size-[13px] shrink-0" aria-hidden />, text: `#${pullRequest.number} ${pullRequest.title}`, remove: "Remove pull request", clear: () => setPullRequest(null) }
    : issue
      ? { testId: "picked-issue", icon: issue.provider === "github" ? <Github className="size-[13px] shrink-0" aria-hidden /> : <LogoLinear className="size-[13px] shrink-0" aria-hidden />, text: `${issue.identifier} ${issue.title}`, remove: "Remove issue", clear: clearIssue }
      : checkoutBranch
        ? { testId: "picked-branch", icon: <GitBranch className="size-[13px] shrink-0" aria-hidden />, text: checkoutBranch, remove: "Remove branch", clear: () => pickBranch({ kind: "new" }) }
        : null;

  const pickProject = async () => {
    try {
      await openLocalProject();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const dictationContext = useDictationContext(NEW_SESSION_TARGET, remote ? undefined : preset?.cwd ?? project?.path ?? quickCwd ?? undefined, remote, text, caret);
  const dictation = useDictationInto(NEW_SESSION_TARGET, text, setText, ref, dictationContext);
  useDictationShortcuts(dictation);
  const aiEditorCwd = remote ? null : (projectless ? quickCwd : preset?.cwd ?? project?.path ?? null);
  const aiEditorBackend = useMemo(
    () => (prefs.aiEditor ? draftAiEditor(aiEditorCwd) : null),
    [prefs.aiEditor, aiEditorCwd],
  );
  const keymap = useKeymap();
  const sendKeys = keymap["composer.send"][0];
  // A start that failed after the form was left comes back to this form only when it is the
  // same project (or the same kind of chat), and never over another draft.
  const rollbackContext: RollbackContext | null = projectless ? { kind: "chat", quick }
    : machine || cloud || !project ? null
    : { kind: "project", projectPath: project.path };
  const rollbackKey = !rollbackContext ? null : rollbackContext.kind === "project" ? `project:${rollbackContext.projectPath}` : `chat:${rollbackContext.quick}`;
  const draftEmpty = !text.trim() && attach.images.length + attach.files.length === 0 && !issue && !pullRequest && !checkoutBranch && !quickCwd && !orchestrateAgain;
  const restoreRollback = useRef<() => void>(() => {});
  restoreRollback.current = () => {
    if (!rollbackContext) return;
    if (!draftEmpty) {
      const waiting = peekOptimisticRollback(rollbackContext);
      if (waiting) setError(`${waiting.error} The prompt that did not start comes back here once this box is empty.`);
      return;
    }
    const rolled = takeOptimisticRollback(rollbackContext);
    if (!rolled) return;
    setText(rolled.text);
    setError(rolled.error);
    const restoreInputs: FileInput[] = [
      ...rolled.images.map((img) => ({ name: img.name ?? "image.png", data: img.data, mediaType: img.mediaType })),
      ...rolled.files,
    ];
    if (restoreInputs.length) void attach.addInputs(restoreInputs).catch(() => {});
    if (projectless) {
      setQuickCwd(rolled.quickCwd ?? null);
      return;
    }
    if (rolled.useWorktree !== undefined) setUseWorktree(rolled.useWorktree);
    if (rolled.pullRequest) {
      setIssue(null);
      setCheckoutBranch(null);
      setUseWorktree(true);
      setPullRequest(rolled.pullRequest);
    } else if (rolled.issue) {
      pickIssue(rolled.issue);
    }
    if (rolled.checkoutBranch) {
      setCheckoutBranch(rolled.checkoutBranch);
      setUseWorktree(true);
    }
    if (rolled.pipeline) pipelineLaunch.restore(rolled.pipeline);
    setOrchestrateAgain(!!rolled.orchestrate);
  };
  useEffect(() => subscribeOptimisticRollback(() => restoreRollback.current()), []);
  useEffect(() => {
    restoreRollback.current();
  }, [rollbackKey, draftEmpty]);

  const pending = unsettledCreate.current;
  const retryingCloudCreate = !!pending && pending.project.key === cloud?.project?.key &&
    pending.form.prompt === text && pending.form.agent === harness?.id && pending.form.model === modelId &&
    pending.form.effort === (effort ?? "") && pending.form.mode === mode &&
    (pending.form.idleSuspendMinutes ?? null) === idleMinutes &&
    (!placement.startsNew || (pending.form.provider === (placement.offer?.id ?? selectedProvider) && pending.form.accessMode === accessMode));

  // A screenshot or a file alone is a prompt, as it is in the session composer.
  const canSend = useMemo(
    () =>
      machine
        ? !!machine.client && !!machine.project && !!harness && (text.trim().length > 0 || (attachAllowed && hasImages) || !!issue) && !busy && machineSignIn !== "signedOut"
        : cloud
        ? !!cloud.project && !!harness && (text.trim().length > 0 || (attachAllowed && hasImages)) && !busy && cloud.project.selected && cloud.mayStart === true && (!placement.blocked || retryingCloudCreate)
        : projectless
          ? !!harness && available && (text.trim().length > 0 || hasImages) && !busy
          : !!project && !!harness && available && (text.trim().length > 0 || hasImages || !!issue || !!pullRequest) && !busy && !prMention.attaching,
    [machine, machineSignIn, cloud, projectless, project, harness, available, text, attachAllowed, hasImages, issue, pullRequest, busy, prMention.attaching, placement.blocked, retryingCloudCreate],
  );

  const cloudRequest = (promptOverride?: string): CloudSessionRequest => {
    const effectiveAgent = vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness!.id;
    const images = attachAllowed ? [...attach.images] : [];
    const files = attachAllowed ? [...attach.files] : [];
    return {
      agent: effectiveAgent,
      model: effectiveAgent === CLAUDE_CLOUD_HARNESS ? "" : modelId,
      effort: effectiveAgent === CLAUDE_CLOUD_HARNESS ? null : effort,
      mode,
      // The person's own words: a retry compares them, and the shared prompts are added once, as the request leaves (cloudNewSession).
      prompt: promptOverride ?? text,
      useWorktree,
      ...(useWorktree && cloudBase ? { baseRef: cloudBase } : {}),
      ...(automates(pipelineLaunch.value) ? { pipeline: { ...launchOptions(pipelineLaunch.value), on: true }, pipelineSettings: pipelineLaunch.settings } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(idleMinutes !== null ? { idleSuspendMinutes: idleMinutes } : {}),
    };
  };

  /**
   * A cloud start's error. At the running limit (the server's code, or the
   * quota pre-check while the list shows running slots full), say how many
   * run and offer to stop one.
   */
  const showCloudError = (e: unknown, orgId: string) => {
    const code = e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : null;
    const atRunningLimit = code === RUNNING_LIMIT_CODE || (code === "cloud_workspace_quota_exceeded" && runningLimitReached(orgId));
    setLimitOrg(atRunningLimit ? orgId : null);
    setErrorOrg(orgId);
    setPausedFor(e instanceof ProvidersPaused ? e.providers : null);
    setError(atRunningLimit ? runningLimitMessage(orgId) : (placement.startsNew ? cloudPlacementError : cloudStartError)(e, orgId));
    // Refused for lack of role: read the roles again, so the form and the menus stop offering it.
    if (isRoleRefusal(e)) void refreshAccountRoles(true);
  };

  /**
   * Start in the cloud: reuse or wake a workspace of the project, or create
   * one. Pressing Create is the decision to create: nothing asks again
   * (PRO-409), and the button stays busy until the session opens.
   */
  const createCloud = async (promptOverride?: string) => {
    if (!cloud?.project || !harness || !canSend || !cloudPlan) return;
    if (dictation.dictating) await stopDictation();
    setBusy(true);
    setError(null);
    setLimitOrg(null);
    setPausedFor(null);
    const project = cloud.project;
    const plan = placement.startsNew ? cloudPlan : planCloudStart(project);
    // Held past this call while a new workspace starts; `followLaunch` opens its session.
    let held = false;
    try {
      if (plan.kind === "create") {
        const request = cloudRequest(promptOverride);
        if (request.images?.length || request.files?.length) {
          setError("Attachments can be added once the new cloud VM starts.");
          return;
        }
        // The limits are still checked first; the wait reads as one step, the create the person asked for.
        setStarting("Creating the VM…");
        const prepared = pending && retryingCloudCreate ? pending
          : placement.startsNew && placement.quote && placement.idleOptions ? await prepareCloudCreate(project, request, {
            quote: placement.quote, defaultIdleSuspendMinutes: placement.idleOptions.defaultMinutes, accessMode,
          })
          : await prepareCloudCreate(project, request);
        unsettledCreate.current = null;
        setStarting(`Creating the workspace on ${quoteText(prepared.quote, placement.offer?.label ?? prepared.providerLabel).machine}…`);
        let snapshot;
        try {
          snapshot = await confirmCloudCreate(prepared);
        } catch (e) {
          if (isClientError(e) && e.retryWithSameIdempotencyKey) unsettledCreate.current = prepared;
          throw e;
        }
        setText("");
        launchSeen.current = false;
        setLaunching({ orgId: prepared.orgId, workspaceId: snapshot.workspace.id, projectKey: project.key });
        setStarting("Starting the VM…");
        held = true;
      } else {
        const draftText = promptOverride ?? text;
        const swarmLaunch = resolveSwarmTaskLaunch({
          text: draftText,
          hasAttachments: hasImages,
          swarmAllowed,
          effectiveConfig: effectiveSwarm,
        });
        if (swarmLaunch?.explicitCommand) {
          const problem = swarmCommandProblem(draftText, hasImages);
          if (problem) {
            setSwarmError(problem);
            return;
          }
        }
        setSwarmError(null);
        const parsedSwarm = swarmLaunch?.parsed ?? null;
        let req = cloudRequest(promptOverride);
        let launchedCloudSwarm: SwarmSnapshot | null = null;
        if (parsedSwarm && remoteSwarmClient) {
          setStarting("Starting the team…");
          const bootstrapped = await bootstrapNewSessionSwarm(
            parsedSwarm,
            undefined,
            undefined,
            parsedSwarm.rootDir || undefined,
            modelId,
            swarmScopeKey,
            swarmLaunch?.explicitCommand ?? false,
            { remoteClient: remoteSwarmClient },
          );
          launchedCloudSwarm = bootstrapped.snapshot;
          req = {
            ...req,
            ...(parsedSwarm.coordinatorAgent?.trim() ? { agent: parsedSwarm.coordinatorAgent.trim() } : {}),
            ...(parsedSwarm.coordinatorModel?.trim() ? { model: parsedSwarm.coordinatorModel.trim() } : {}),
            ...(parsedSwarm.coordinatorEffort?.trim() ? { effort: parsedSwarm.coordinatorEffort.trim() } : {}),
            prompt: bootstrapped.prompt,
            title: bootstrapped.title,
          };
        }
        setStarting(plan.kind === "wake" ? `Resuming ${plan.node.item.workspace.name}…` : "Starting the session…");
        const stop = new AbortController();
        if (plan.kind === "wake") setResuming({ orgId: project.orgId, workspaceId: plan.node.item.workspace.id, askedAt: Date.now(), stop });
        const createdKey = await (plan.kind === "wake"
          ? startInWorkspace(plan, req, { signal: stop.signal, select: () => mounted.current, onConnected: () => { setResuming(null); setStarting("Starting the session…"); } })
          : startInWorkspace(plan, req));
        if (launchedCloudSwarm && createdKey) {
          notifySwarmLaunched(launchedCloudSwarm, createdKey);
        }
        const createdSessionId = parseCloudWorkspaceKey(createdKey)?.sessionId;
        if (createdSessionId && remoteSwarmClient) {
          promoteSessionStickyToNewSession(swarmScopeKey, createdSessionId, remoteSwarmClient);
        }
        setText("");
        attach.clear();
      }
    } catch (e) {
      // The person stopped waiting: their message is still here, and there is nothing to report.
      const code = e instanceof Error ? e.message : null;
      if (e instanceof CloudStartFailed && e.refused) showCloudError(e, project.orgId);
      else if (e instanceof CloudStartFailed && plan.kind !== "create") {
        const { id, name } = plan.node.item.workspace;
        const item = findCloudWorkspace(getCloudCatalog(), project.orgId, id);
        const why = item && resumeFailed(item) && item.latestOperation?.errorCode ? ` ${operationFailureText(item.latestOperation)}` : "";
        showCloudError(new Error(`${name} did not start.${why} Your message is kept here.`), project.orgId);
      } else if (code === "cloud_workspace_still_starting" && plan.kind !== "create") {
        showCloudError(new Error(`${plan.node.item.workspace.name} is still starting. Your message is kept here: send it again when the VM is ready.`), project.orgId);
      } else if (code !== "cloud_wait_stopped") showCloudError(e, project.orgId);
    } finally {
      setResuming(null);
      if (!held) {
        setStarting(null);
        setBusy(false);
      }
    }
  };

  // The new workspace's start, read from the catalog: where it is, and the
  // end of the wait (its session is there, it failed, or the form moved on).
  const launchProjectKey = cloud?.project?.key ?? null;
  useEffect(() => {
    if (!launching) return;
    const release = (failure: string | null = null) => {
      launchSeen.current = false;
      setLaunching(null);
      setStarting(null);
      setBusy(false);
      if (failure) {
        setErrorOrg(launching.orgId);
        setError(failure);
      }
    };
    if (launchProjectKey !== launching.projectKey) return release();
    const item = findCloudWorkspace(catalog, launching.orgId, launching.workspaceId);
    // Not listed yet; once it was, gone means deleted or archived elsewhere.
    if (!item) return launchSeen.current ? release() : undefined;
    launchSeen.current = true;
    if (item.workspace.launch?.sessionId) return release();
    const phase = phaseOf(item);
    if (phase === "failed") return release(failureMessage(item));
    if (phase === "canceled") return release("The VM's start was canceled.");
    // Up with no first session to open (an older server): the sidebar row is the way in.
    if (phase === "running") return release();
    const label = PHASES.find((entry) => entry.id === phase)?.label ?? "Starting";
    setStarting(`Starting the VM: ${midSentence(label)}…`);
  }, [launching, catalog, launchProjectKey]);

  /**
   * Create on the chosen machine: `session.create` with its project, in a new
   * worktree there, the first prompt inside the one idempotent call. A Create
   * pressed again after a lost answer reuses the id, so the session and its
   * first prompt happen once; the session opens in the machine session view.
   */
  const createOnMachine = async (promptOverride?: string) => {
    if (!machine?.client || !machine.project || !harness || !canSend) return;
    const draftText = promptOverride ?? text;
    const swarmLaunch = resolveSwarmTaskLaunch({
      text: draftText,
      hasAttachments: hasImages,
      swarmAllowed,
      effectiveConfig: effectiveSwarm,
    });
    if (swarmLaunch?.explicitCommand) {
      const problem = swarmCommandProblem(draftText, hasImages);
      if (problem) {
        setSwarmError(problem);
        return;
      }
    }
    setSwarmError(null);
    const parsedSwarm = swarmLaunch?.parsed ?? null;
    if (dictation.dictating) await stopDictation();
    const client = machine.client;
    const projectId = machine.project.projectId;
    const baseRef = useWorktree ? machineBase : null;
    const effectiveAgent = vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness.id;
    const effectiveModel = effectiveAgent === CLAUDE_CLOUD_HARNESS ? "" : modelId;
    const effectiveEffort = effectiveAgent === CLAUDE_CLOUD_HARNESS ? null : effort;
    const images = attachAllowed ? [...attach.images] : [];
    const files = attachAllowed ? [...attach.files] : [];
    const pipelineActive = !issue && automates(pipelineLaunch.value);
    const issuePipeline = issue
      ? (issue.provider !== "jira" && !pipelineLaunch.unavailable && pipelineLaunch.settings.enabled && pipelineLaunch.value.on !== false)
      : false;
    const machinePipelineOptions = pipelineActive || (issuePipeline && pipelineLaunch.chosen) ? launchOptions(pipelineLaunch.value) : null;
    const queuedAttachmentIds = attachAllowed ? attach.attachments.filter((item) => !item.refused).map((item) => item.id) : [];
    // The id follows what the person asked for, not the prompt read below: an issue's comments may change between tries.
    const id = machineAttempt.idFor({
      machine: machine.machineId,
      projectId,
      agent: effectiveAgent,
      model: effectiveModel,
      effort: effectiveEffort,
      mode,
      text: draftText,
      issue: issue?.id ?? null,
      baseRef,
      useWorktree,
      pipeline: pipelineActive ? machinePipelineOptions : issuePipeline ? (machinePipelineOptions ?? true) : false,
      attachments: queuedAttachmentIds.length ? queuedAttachmentIds : undefined,
    });
    setBusy(true);
    setError(null);
    try {
      let prompt = draftText;
      if (issue) {
        const read = issueSource ?? project?.path ?? null;
        const about = read ? await issuePromptWithComments(read, issue) : issuePrompt(issue);
        prompt = [draftText.trim(), about].filter(Boolean).join("\n\n");
      }
      let title = issue ? `${issue.identifier} ${issue.title}`.slice(0, 80) : initialSessionTitle(parsedSwarm?.goal ?? draftText, 80);
      let launchedMachineSwarm: SwarmSnapshot | null = null;
      if (parsedSwarm && remoteSwarmClient) {
        const bootstrapped = await bootstrapNewSessionSwarm(
          parsedSwarm,
          undefined,
          undefined,
          parsedSwarm.rootDir || undefined,
          modelId,
          swarmScopeKey,
          swarmLaunch?.explicitCommand ?? false,
          { remoteClient: remoteSwarmClient, projectId },
        );
        launchedMachineSwarm = bootstrapped.snapshot;
        prompt = bootstrapped.prompt;
        title = bootstrapped.title;
      }
      const launchAgent = parsedSwarm?.coordinatorAgent?.trim() || effectiveAgent;
      const launchModel = parsedSwarm?.coordinatorModel?.trim() || effectiveModel;
      const launchEffort = parsedSwarm?.coordinatorEffort?.trim() || effectiveEffort;
      const nativeCodex = (await experimental.nativeCodexFor(launchAgent)) || undefined;
      const made = await createMachineSession(client, {
        machineId: machine.machineId,
        projectId,
        agent: launchAgent,
        model: launchModel,
        effort: launchEffort,
        mode,
        prompt,
        title,
        useWorktree,
        worktreeName: issue ? issueWorktreeName(issue.identifier, issue.title) : null,
        baseRef,
        issue: issue ? { ref: { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url }, body: ("description" in issue && typeof issue.description === "string" ? issue.description : null) ?? issue.body ?? null, pipeline: issuePipeline } : null,
        ...(pipelineActive ? { pipeline: true, pipelineOptions: machinePipelineOptions!, pipelineSettings: pipelineLaunch.settings } : {}),
        ...(issuePipeline && machinePipelineOptions ? { pipelineOptions: machinePipelineOptions } : {}),
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
        nativeCodex,
      }, id);
      if (launchedMachineSwarm && made.key) {
        notifySwarmLaunched(launchedMachineSwarm, made.key);
      }
      if (remoteSwarmClient) {
        promoteSessionStickyToNewSession(swarmScopeKey, made.sessionId, remoteSwarmClient);
        if (parsedSwarm && swarmLaunch?.explicitCommand) {
          commitSwarmTaskLaunchToStickyConfig(made.sessionId, parsedSwarm, remoteSwarmClient);
        }
      }
      machineAttempt.settle(null);
      setText("");
      attach.clear();
      setIssue(null);
      setIssueSource(null);
      // The session is there and open; a first prompt that did not go says why in its transcript too.
      if (made.startError) console.error("the first prompt on the machine did not go", made.startError);
    } catch (e) {
      machineAttempt.settle(e);
      setError(machineStartError(e, machine.name));
    } finally {
      setBusy(false);
    }
  };

  const pickQuickFolder = async () => {
    try {
      const dir = await openDialog({ directory: true, multiple: false, title: "Choose a folder for this chat" });
      if (typeof dir === "string") setQuickCwd(dir);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  /** Share the composer without changing ordinary chats into disposable quick chats. */
  const createProjectless = async (promptOverride?: string) => {
    if (!harness || !canSend) return;
    const draftText = promptOverride ?? text;
    const swarmLaunch = resolveSwarmTaskLaunch({
      text: draftText,
      hasAttachments: hasImages,
      swarmAllowed,
      effectiveConfig: effectiveSwarm,
    });
    if (swarmLaunch?.explicitCommand) {
      const problem = swarmCommandProblem(draftText, hasImages);
      if (problem) {
        setSwarmError(problem);
        return;
      }
    }
    const parsedSwarm = swarmLaunch?.parsed ?? null;
    setSwarmError(null);
    if (dictation.dictating) await stopDictation();
    const promptText = draftText;
    const title = initialSessionTitle(parsedSwarm?.goal ?? promptText);
    const images = [...attach.images];
    const files = [...attach.files];
    const chosenQuickCwd = quickCwd;
    const sectionId = store.newSessionSectionId;
    const optimisticHost = getOptimisticSessionHost();

    if (optimisticHost) {
      const optId = createOptimisticSessionId();
      const optTabId = createOptimisticTabId();
      const nowIso = new Date().toISOString();
      const requestId = crypto.randomUUID();
      showFirstMessage(optId, optTabId, {
        requestId,
        text: promptText,
        images: images.map(({ mediaType, data, name }) => ({ url: `data:${mediaType};base64,${data}`, name })),
        files: files.map(({ name }) => ({ name })),
        startedAt: Date.now(),
        error: null,
      });
      if (!compact) prepareNewSessionOverview(optId);
      optimisticHost.begin({
        id: optId,
        kind: quick ? "quick" : "project",
        projectPath: chosenQuickCwd ?? store.chatsPath ?? "",
        cwd: chosenQuickCwd ?? store.chatsPath ?? "",
        worktreeName: null,
        branch: null,
        baseRef: null,
        worktreeRemoved: false,
        title: title || "New session",
        created: nowIso,
        modified: nowIso,
        archived: false,
        pinned: false,
        activeTab: optTabId,
        tabs: [
          {
            id: optTabId,
            harness: vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness.id,
            model: vendorCloudActive && vendorCloudChoice === CLAUDE_CLOUD_HARNESS ? "" : modelId,
            effort: vendorCloudActive && vendorCloudChoice === CLAUDE_CLOUD_HARNESS ? null : effort,
            permissionMode: mode,
            status: "in_progress",
            created: nowIso,
            modified: nowIso,
          },
        ],
      });
      setText("");
      attach.clear();
      setQuickCwd(null);
      setError(null);
      // Everything the form held goes back to a chat form if the start fails (the folder too).
      const rollBack = (error: string) => {
        dropOptimisticTabLog(optId, optTabId);
        optimisticHost.rollback(optId, { text: promptText, error, images, files, projectPath: null, quick, modal, quickCwd: chosenQuickCwd });
      };
      const chatAgent = parsedSwarm?.coordinatorAgent?.trim() || harness.id;
      const chatModel = parsedSwarm?.coordinatorModel?.trim() || modelId;
      const chatEffort = parsedSwarm?.coordinatorEffort?.trim() || effort;
      const chatHarnessObj = harnesses.find((h) => h.id === chatAgent) ?? harness;
      let s: SessionEntry;
      try {
        const checked = await readiness.refreshAgent(chatAgent);
        const blocked = checked && readinessBlock(chatHarnessObj.name, checked);
        if (blocked) {
          rollBack(blocked);
          return;
        }
        s = await (quick ? createQuickChat : createChat)({
          title,
          cwd: chosenQuickCwd,
          ...(sectionId ? { sectionId } : {}),
          tab: { harness: chatAgent, model: chatModel, effort: chatEffort, permissionMode: mode },
          ...onAccount,
        });
      } catch (e) {
        rollBack(errorMessage(e));
        return;
      }
      // The chat exists from here: it is never rolled back.
      const tabId = s.tabs[0].id;
      let finalPrompt = promptText;
      if (parsedSwarm) {
        try {
          const rootDir = s.cwd || chosenQuickCwd || store.chatsPath || ".";
          finalPrompt = (
            await bootstrapNewSessionSwarm(
              parsedSwarm,
              s.id,
              tabId,
              rootDir,
              modelId,
              swarmScopeKey,
              swarmLaunch?.explicitCommand ?? false,
            )
          ).prompt;
        } catch (e) {
          const reason = errorMessage(e).replace(/[.\s]+$/, "");
          reconcileOptimisticTabLog(optId, optTabId, s.id, tabId);
          optimisticHost.reconcile(optId, s);
          showFirstMessage(s.id, tabId, {
            requestId,
            text: promptText,
            images: images.map(({ mediaType, data, name }) => ({ url: `data:${mediaType};base64,${data}`, name })),
            files: files.map(({ name }) => ({ name })),
            startedAt: Date.now(),
            error: `The team did not start: ${reason}. The message is back in the composer.`,
          });
          const typed = getDraft(tabId).trim();
          setDraft(tabId, typed ? `${promptText}\n\n${typed}` : promptText);
          return;
        }
      }
      reconcileOptimisticTabLog(optId, optTabId, s.id, tabId);
      optimisticHost.reconcile(optId, s);
      if (files.length) onCreated?.(s.id, tabId, finalPrompt, images, files);
      else onCreated?.(s.id, tabId, finalPrompt, images);
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const chatAgent = parsedSwarm?.coordinatorAgent?.trim() || harness.id;
      const chatModel = parsedSwarm?.coordinatorModel?.trim() || modelId;
      const chatEffort = parsedSwarm?.coordinatorEffort?.trim() || effort;
      const chatHarnessObj = harnesses.find((h) => h.id === chatAgent) ?? harness;
      const checked = await readiness.refreshAgent(chatAgent);
      const blocked = checked && readinessBlock(chatHarnessObj.name, checked);
      if (blocked) { setError(blocked); return; }
      const s = await (quick ? createQuickChat : createChat)({ title, cwd: chosenQuickCwd, ...(sectionId ? { sectionId } : {}), tab: { harness: chatAgent, model: chatModel, effort: chatEffort, permissionMode: mode }, ...onAccount });
      const tabId = s.tabs[0].id;
      const finalPrompt = parsedSwarm
        ? (
            await bootstrapNewSessionSwarm(
              parsedSwarm,
              s.id,
              tabId,
              s.cwd || chosenQuickCwd || store.chatsPath || ".",
              modelId,
              swarmScopeKey,
              swarmLaunch?.explicitCommand ?? false,
            )
          ).prompt
        : promptText;
      setText("");
      attach.clear();
      setQuickCwd(null);
      if (!compact) prepareNewSessionOverview(s.id);
      selectSession(s.id);
      if (files.length) onCreated?.(s.id, tabId, finalPrompt, images, files);
      else onCreated?.(s.id, tabId, finalPrompt, images);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const create = async (orchestrateAsked = false, promptOverride?: string) => {
    const draftText = promptOverride ?? text;
    const appCommand = !hasImages ? parseAppSlashCommand(draftText) : null;
    if (appCommand?.name === "plan") {
      menuSelection.selectMode("plan");
      updateText(appCommand.args);
      requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
      return;
    }
    if (projectless) return createProjectless(promptOverride);
    if (!swarmAllowed && (machine || cloud) && parseSwarmCommand(draftText) !== null) {
      setError(
        cloud
          ? "A team of agents works only on this computer. Switch to This computer to start one, or send without /swarm to run on the cloud VM."
          : `A team of agents works only on this computer. Switch to This computer to start one, or send without /swarm to run on ${machine?.name ?? "this machine"}.`,
      );
      return;
    }
    if (machine) return createOnMachine(promptOverride);
    if (cloud) return createCloud(promptOverride);
    if (!project || !harness || !canSend) return;
    const swarmLaunch = resolveSwarmTaskLaunch({
      text: draftText,
      hasAttachments: hasImages,
      swarmAllowed,
      effectiveConfig: effectiveSwarm,
    });
    if (swarmLaunch?.explicitCommand) {
      const problem = swarmCommandProblem(draftText, hasImages);
      if (problem) {
        setSwarmError(problem);
        return;
      }
    }
    const parsedSwarm = swarmLaunch?.parsed ?? null;
    setSwarmError(null);
    standby.release();
    const orchestrate = (orchestrateAsked || orchestrateAgain) && orchestrateShown;
    if (dictation.dictating) await stopDictation();
    const promptText = draftText;
    // The backend names an untitled session itself, so an image-only prompt
    // sends an empty title rather than inventing one here.
    const title = initialSessionTitle(parsedSwarm?.goal ?? promptText) || (issue?.title || pullRequest?.title || "").slice(0, 60);
    const images = [...attach.images];
    const files = [...attach.files];
    // Named for the work: the issue's name when there is one, else the prompt's words; the drawn name when they say nothing.
    // An existing branch's worktree is named after the branch. `create_session` applies sanitising and collision rules directly.
    const named = pullRequest ? `pr-${pullRequest.number}-${pullRequest.title}` : checkoutBranch ? (checkoutBranch.split("/").pop() ?? "") : !preset?.cwd && useWorktree && !issue ? worktreeNameFromPrompt(parsedSwarm?.goal || promptText) : "";
    const worktreeName = named || workspaceName || null;
    const pickedIssue = issue;
    const pickedPr = pullRequest;
    const chosenCheckoutBranch = checkoutBranch;
    const chosenPresetCwd = preset?.cwd ?? null;
    const chosenBaseRef = preset?.fromBranch ?? null;
    const sectionId = store.newSessionSectionId;
    const pipelineChoice = pipelineLaunch.value;
    const optimisticHost = getOptimisticSessionHost();

    if (optimisticHost) {
      const optId = createOptimisticSessionId();
      const optTabId = createOptimisticTabId();
      const nowIso = new Date().toISOString();
      const requestId = crypto.randomUUID();
      const previewPrompt = pickedPr
        ? [promptText.trim(), `Continue work on pull request #${pickedPr.number}: ${pickedPr.title}\n${pickedPr.url}`].filter(Boolean).join("\n\n")
        : promptText;
      const preview = {
        requestId,
        text: previewPrompt,
        images: images.map(({ mediaType, data, name }: ImageInput) => ({ url: `data:${mediaType};base64,${data}`, name })),
        files: files.map(({ name }: FileInput) => ({ name })),
        startedAt: Date.now(),
      };
      showFirstMessage(optId, optTabId, { ...preview, error: null });
      if (!compact) prepareNewSessionOverview(optId);
      optimisticHost.begin({
        id: optId,
        kind: "project",
        projectPath: project.path,
        cwd: chosenPresetCwd ?? project.path,
        worktreeName: !chosenPresetCwd && useWorktree ? worktreeName : null,
        branch: chosenCheckoutBranch ?? chosenBaseRef ?? status?.branch ?? null,
        baseRef: !chosenPresetCwd && useWorktree ? chosenBaseRef : null,
        worktreeRemoved: false,
        title: title || "New session",
        created: nowIso,
        modified: nowIso,
        archived: false,
        pinned: false,
        activeTab: optTabId,
        tabs: [
          {
            id: optTabId,
            harness: vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness.id,
            model: vendorCloudActive && vendorCloudChoice === CLAUDE_CLOUD_HARNESS ? "" : modelId,
            effort: vendorCloudActive && vendorCloudChoice === CLAUDE_CLOUD_HARNESS ? null : effort,
            permissionMode: mode,
            status: "in_progress",
            created: nowIso,
            modified: nowIso,
          },
        ],
      });
      setText("");
      setIssue(null);
      setPullRequest(null);
      setCheckoutBranch(null);
      setOrchestrateAgain(false);
      attach.clear();
      setError(null);
      const projectPath = project.path;
      // Everything the form held goes back to this project's form if the start fails before the session exists.
      const rollBack = (error: string) => {
        dropOptimisticTabLog(optId, optTabId);
        const rollback: OptimisticRollback = {
          text: promptText,
          error,
          images,
          files,
          projectPath,
          quick: false,
          modal,
          issue: pickedIssue,
          pullRequest: pickedPr,
          checkoutBranch: chosenCheckoutBranch,
          useWorktree,
          orchestrate,
          pipeline: pipelineChoice,
        };
        optimisticHost.rollback(optId, rollback);
      };
      const launchAgent =
        parsedSwarm?.coordinatorAgent?.trim() ||
        (vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness.id);
      const launchModel =
        parsedSwarm?.coordinatorModel?.trim() ||
        (launchAgent === CLAUDE_CLOUD_HARNESS ? "" : modelId);
      const launchEffort =
        parsedSwarm?.coordinatorEffort?.trim() ||
        (launchAgent === CLAUDE_CLOUD_HARNESS ? null : effort);
      const readinessAgent = isVendorCloudHarness(launchAgent) ? harness.id : launchAgent;
      const launchHarnessObj = harnesses.find((h) => h.id === readinessAgent) ?? harness;
      let s: SessionEntry;
      try {
        const checked = await readiness.refreshAgent(readinessAgent);
        const blocked = checked && readinessBlock(launchHarnessObj.name, checked);
        if (blocked) {
          rollBack(blocked);
          return;
        }
        s = await api.createSession({
          ...(sectionId ? { sectionId } : {}),
          projectPath,
          title,
          useWorktree: chosenPresetCwd ? false : useWorktree,
          onMain: !chosenPresetCwd && !useWorktree,
          worktreeName: !chosenPresetCwd && useWorktree ? worktreeName : null,
          checkoutBranch: !chosenPresetCwd && useWorktree ? chosenCheckoutBranch : null,
          ...(pickedPr ? { checkoutPr: pickedPr.number } : {}),
          baseRef: !chosenPresetCwd && useWorktree ? chosenBaseRef : null,
          cwd: chosenPresetCwd,
          tab: { harness: launchAgent, model: launchModel, effort: launchEffort, permissionMode: mode },
          ...onAccount,
          ...(orchestrate ? { orchestrate: true } : {}),
        });
      } catch (e) {
        rollBack(errorMessage(e));
        return;
      }
      // The session and its worktree exist from here. A later failure is never rolled back, or the
      // session would be left on the backend with nothing in the window showing it: it opens with
      // the first message marked unsent and the prompt back in its composer.
      if (outsideCode && outsideMode) await keepPickedMode(s, outsideMode);
      const tabId = s.tabs[0].id;
      let first = previewPrompt;
      let stage: "issue" | "pipeline" | "swarm" = "issue";
      try {
        if (pickedIssue) {
          const ref = { provider: pickedIssue.provider, id: pickedIssue.id, identifier: pickedIssue.identifier, title: pickedIssue.title, url: pickedIssue.url };
          const [, about] = await Promise.all([
            linkSessionIssue(s.id, ref).catch((cause) => console.error("the new session was not linked to its issue", cause)),
            issuePromptWithComments(projectPath, pickedIssue),
          ]);
          first = [promptText.trim(), about].filter(Boolean).join("\n\n");
        }
        stage = "pipeline";
        const launched = await preparePipelineLaunch(s.id, tabId, first, pipelineChoice);
        let prompt = orchestrate ? orchestratePrompt(launched) : launched;
        if (parsedSwarm) {
          stage = "swarm";
          const rootDir = s.cwd || chosenPresetCwd || projectPath;
          const { prompt: coordinatorPrompt } = await bootstrapNewSessionSwarm(
            parsedSwarm,
            s.id,
            tabId,
            rootDir,
            modelId,
            swarmScopeKey,
            swarmLaunch?.explicitCommand ?? false,
          );
          const extraContext = launched !== promptText && launched.startsWith(promptText.trim())
            ? launched.slice(promptText.trim().length).trim()
            : "";
          prompt = extraContext ? `${coordinatorPrompt}\n\n${extraContext}` : coordinatorPrompt;
        }
        reconcileOptimisticTabLog(optId, optTabId, s.id, tabId);
        optimisticHost.reconcile(optId, s);
        if (orchestrate && !parsedSwarm) showRunView(s.id, true);
        if (files.length) onCreated?.(s.id, tabId, prompt, images, files);
        else onCreated?.(s.id, tabId, prompt, images);
      } catch (e) {
        const reason = errorMessage(e).replace(/[.\s]+$/, "");
        const message = stage === "pipeline"
          ? `Automation did not start: ${reason}. The message is back in the composer: send it to go on without automation.`
          : stage === "swarm"
            ? `The team did not start: ${reason}. The message is back in the composer.`
            : `${reason}. The message is back in the composer.`;
        reconcileOptimisticTabLog(optId, optTabId, s.id, tabId);
        optimisticHost.reconcile(optId, s);
        showFirstMessage(s.id, tabId, { ...preview, text: first, error: message });
        const typed = getDraft(tabId).trim();
        setDraft(tabId, typed ? `${first}\n\n${typed}` : first);
      }
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const launchAgent =
        parsedSwarm?.coordinatorAgent?.trim() ||
        (vendorCloudActive && vendorCloudChoice ? vendorCloudChoice : harness.id);
      const launchModel =
        parsedSwarm?.coordinatorModel?.trim() ||
        (launchAgent === CLAUDE_CLOUD_HARNESS ? "" : modelId);
      const launchEffort =
        parsedSwarm?.coordinatorEffort?.trim() ||
        (launchAgent === CLAUDE_CLOUD_HARNESS ? null : effort);
      const readinessAgent = isVendorCloudHarness(launchAgent) ? harness.id : launchAgent;
      const launchHarnessObj = harnesses.find((h) => h.id === readinessAgent) ?? harness;
      const checked = await readiness.refreshAgent(readinessAgent);
      const blocked = checked && readinessBlock(launchHarnessObj.name, checked);
      if (blocked) { setError(blocked); return; }
      const s = await api.createSession({
        ...(sectionId ? { sectionId } : {}),
        projectPath: project.path,
        title,
        useWorktree: chosenPresetCwd ? false : useWorktree,
        onMain: !chosenPresetCwd && !useWorktree,
        worktreeName: !chosenPresetCwd && useWorktree ? worktreeName : null,
        checkoutBranch: !chosenPresetCwd && useWorktree ? chosenCheckoutBranch : null,
        ...(pickedPr ? { checkoutPr: pickedPr.number } : {}),
        baseRef: !chosenPresetCwd && useWorktree ? chosenBaseRef : null,
        cwd: chosenPresetCwd,
        tab: { harness: launchAgent, model: launchModel, effort: launchEffort, permissionMode: mode },
        ...onAccount,
        // Any run it leads waits for the person's Approve, whatever the project's setting.
        ...(orchestrate ? { orchestrate: true } : {}),
      });
      if (outsideCode && outsideMode) await keepPickedMode(s, outsideMode);
      upsertSession(s);
      let first = pickedPr ? [promptText.trim(), `Continue work on pull request #${pickedPr.number}: ${pickedPr.title}\n${pickedPr.url}`].filter(Boolean).join("\n\n") : promptText;
      if (pickedIssue) {
        const ref = { provider: pickedIssue.provider, id: pickedIssue.id, identifier: pickedIssue.identifier, title: pickedIssue.title, url: pickedIssue.url };
        // The link is a convenience; a session that could not be linked still starts.
        const [, about] = await Promise.all([
          linkSessionIssue(s.id, ref).catch((cause) => console.error("the new session was not linked to its issue", cause)),
          issuePromptWithComments(project.path, pickedIssue),
        ]);
        first = [promptText.trim(), about].filter(Boolean).join("\n\n");
      }
      const launched = await preparePipelineLaunch(s.id, s.tabs[0].id, first, pipelineChoice);
      // The plan-a-run request ends the first prompt, and the session opens on its Run tab.
      let prompt = orchestrate ? orchestratePrompt(launched) : launched;
      if (parsedSwarm) {
        const rootDir = s.cwd || chosenPresetCwd || project.path;
        const { prompt: coordinatorPrompt } = await bootstrapNewSessionSwarm(
          parsedSwarm,
          s.id,
          s.tabs[0].id,
          rootDir,
          modelId,
          swarmScopeKey,
          swarmLaunch?.explicitCommand ?? false,
        );
        const extraContext = launched !== promptText && launched.startsWith(promptText.trim())
          ? launched.slice(promptText.trim().length).trim()
          : "";
        prompt = extraContext ? `${coordinatorPrompt}\n\n${extraContext}` : coordinatorPrompt;
      }
      if (orchestrate && !parsedSwarm) showRunView(s.id, true);
      setText("");
      setIssue(null);
      attach.clear();
      if (!compact) prepareNewSessionOverview(s.id);
      selectSession(s.id);
      if (files.length) onCreated?.(s.id, s.tabs[0].id, prompt, images, files);
      else onCreated?.(s.id, s.tabs[0].id, prompt, images);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // "Where it runs" (PRO-348): This Computer, Remote (each organization's cloud) and SSH hosts, first in the header once a project is chosen.
  // A projectless chat has no chip: it can only run on this computer (cloud and SSH sessions start in a project), so there is nothing to choose.
  const whereShown = !projectless && (!!project || !!cloud || !!machine);
  const cloudWhere: CloudWhere[] = cloudChoices.flatMap((section) => {
    if (placement.ready.some(({ orgId }) => orgId === section.orgId)) {
      const rows = placement.rows.filter(({ orgId }) => orgId === section.orgId);
      if (cloud?.project?.orgId === section.orgId && defaultCloudPlan && defaultCloudPlan.kind !== "create") {
        return [{ orgId: section.orgId, orgName: section.orgName, startKey: cloud.project.key, projectCount: 0, locked: null,
          detail: `${defaultCloudPlan.kind === "wake" ? "Wake" : "Use"} ${defaultCloudPlan.node.item.workspace.name}` }, ...rows.filter(({ provider }) => provider)];
      }
      return rows;
    }
    const startable = section.mayStart === true ? section.projects.find((choice) => choice.selected) : undefined;
    const current = cloud?.project && cloud.project.orgId === section.orgId ? cloud.project.key : null;
    return [{
      orgId: section.orgId,
      orgName: section.orgName,
      startKey: current ?? startable?.key ?? null,
      projectCount: section.projects.length,
      locked: section.mayStart === false ? NEW_SESSION_ADMIN_REASON : !startable && !current ? "No cloud projects yet" : null,
    }];
  });
  const whereMenu = whereShown ? (
    <WhereMenu
      lead
      current={machine ? { kind: "machine", machineId: machine.machineId, name: machine.name, machine: machine.machine } : cloud?.project ? { kind: "cloud", orgId: cloud.project.orgId, orgName: cloud.orgName, provider: placement.offer?.id ?? selectedProvider ?? undefined, providerLabel: placement.offer?.label } : { kind: "local" }}
      localProject={project ? { name: project.name, path: project.path } : null}
      localWorktree={useWorktree}
      cloud={cloudWhere}
      showCloudPlacementNote={placement.ready.length > 0}
      onRecheckCloud={placement.ready.length ? placement.recheck : undefined}
      onHere={placement.ready.length ? () => {
        setPlacementChoice(null);
        setVisibility(null);
        runNewSessionHere();
      } : undefined}
      onCloud={placement.ready.length ? (row) => {
        if (!row.startKey) return;
        setPlacementChoice({ orgId: row.orgId, provider: row.provider ?? null });
        if (cloud?.project?.key === row.startKey) return;
        startCloudSessionIn(row.startKey);
      } : undefined}
      disabled={busy}
      onAddMachine={() => setAddingMachine(true)}
    />
  ) : null;
  const projectButton = "flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-body text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";
  const createLabel = projectless ? "Ask" : machine ? `Create on ${machine.name}` : placement.readyHere ? "Create in cloud" : "Create";
  const localGit = !projectless && !remote && isGit && !!project;
  const repoDefaultBase = project?.repositorySettings?.defaultBaseBranch?.trim() || status?.defaultBranch;
  const launchProgress = useCloudStart(undefined, launching?.projectKey === launchProjectKey ? launching : null);
  const hasProject = !!project || !!cloud || !!machine;
  const branchInfo = projectless || !hasProject ? null : cloud ? (whereShown ? null : (
    <span className="flex min-w-0 items-center gap-1.5 truncate px-2 text-support text-muted-foreground" data-testid="cloud-runs-in" title="The agent, its terminals and its files run on a cloud VM of the organization, not on this computer.">
      <Cloud className="size-3.5 shrink-0" /> {cloud.orgName} cloud
    </span>
  )) : !isGit ? (
    <span className="flex items-center gap-1.5 px-2 text-support text-muted-foreground" title="Agents, terminals, and files are available. Git features require a repository.">
      <FolderOpen className="size-3.5" /> No Git
    </span>
  ) : preset?.cwd ? (
    <span className="flex min-w-0 items-center gap-1.5 px-2 text-support text-muted-foreground">
      <GitBranch className="size-3.5 shrink-0" />
      <span className="truncate font-mono">{workspace?.name ?? basename(preset.cwd)}</span>
    </span>
  ) : useWorktree ? (
    <span className="flex min-w-0 items-center gap-1.5 px-2 text-support text-muted-foreground" title={`Works on a new branch of its own, made from ${preset?.fromBranch ?? repoDefaultBase ?? "the default branch"}, so it never touches your other work.`}>
      <GitBranch className="size-3.5 shrink-0" />
      <span className="truncate">New branch</span>
    </span>
  ) : (
    <span className="flex min-w-0 items-center gap-1.5 px-2 text-support text-muted-foreground">
      <GitBranch className="size-3.5 shrink-0" />
      <span className="truncate font-mono">{status?.branch ?? "current branch"}</span>
    </span>
  );
  const displayError = error ?? externalError ?? null;
  const { query: modelQuery, setQuery: setModelQuery, searchInputRef: modelSearchRef, resetQuery: resetModelQuery } = useAgentModelMenu();
  const modelMenu = useRowMenu({
    onOpenChange: (open) => {
      if (open) void menuSelection.refreshModels();
      else resetModelQuery();
    },
  });
  const allCatalogModels = useModels();
  const newSessionMenuAgents = useMemo<AgentModelMenuAgent[]>(() => {
    return menuSelection.harnesses.map((h) => {
      const state = menuSelection.readiness?.[h.id]?.state;
      const unavailable = menuSelection.here && (!h.available || (menuSelection.readiness !== undefined && (!state || state === "missing" || state === "signed_out")));
      const hint = !h.available || state === "missing" ? "not installed" : state === "signed_out" ? "sign in required" : "checking…";
      const setup = unavailable && !remote && (state === "missing" || state === "signed_out");
      return {
        id: h.id,
        name: h.name,
        available: !menuSelection.here || (h.available && state !== "missing"),
        state: state === "missing" || state === "signed_out" || state === "ready" || state === "unknown" ? state : undefined,
        hint: unavailable ? hint : undefined,
        setup,
        disabled: unavailable && !setup,
      };
    });
  }, [menuSelection.harnesses, menuSelection.here, menuSelection.readiness, remote]);
  const allNewSessionChoices = useMemo(() => {
    const availableHarnesses = menuSelection.here
      ? menuSelection.harnesses.filter((h) => h.available && menuSelection.readiness?.[h.id]?.state !== "missing").map((h) => h.id)
      : menuSelection.harnesses.map((h) => h.id);
    return buildUnifiedModelChoices([...menuSelection.models, ...allCatalogModels], {
      availableHarnesses,
      currentHarness: menuSelection.harness?.id ?? null,
      currentModel: menuSelection.modelId || null,
      currentModelLabel: menuSelection.model?.label ?? null,
    });
  }, [allCatalogModels, menuSelection.harness?.id, menuSelection.harnesses, menuSelection.here, menuSelection.model?.label, menuSelection.modelId, menuSelection.models, menuSelection.readiness]);
  const pickModelChoice = (choice: ModelSwitchRequest) => {
    setSetupPick(null);
    menuSelection.selectChoice(choice);
  };
  // The keys the model menu shows beside the favourites work with it closed too, as they do in a chat. As a dialog it
  // stands over a chat that takes the same keys, and comes first. Under Settings or a dialog nobody would see the change,
  // which is saved for later sessions too: there the keys do nothing.
  useFavouriteModelShortcuts((index) => {
    if (ref.current?.closest('[inert], [aria-hidden="true"]')) return;
    const favourite = getFavourites()[index];
    if (!favourite) return sayNoFavourite(index);
    pickModelChoice({ provider: favourite.provider, model: favourite.model, effort: favourite.effort, fast: favourite.fast, source: "shortcut" });
  }, { enabled: !busy && !launchProgress, priority: modal ? 1 : undefined });
  const modelText = menuSelection.unavailableModel
    ? `Unavailable: ${menuSelection.unavailableModel}`
    : menuSelection.model
      ? runningModelName(menuSelection.model)
      : (menuSelection.harness?.name ?? "Agent");
  const effortText = menuSelection.effort ? (EFFORT_LABEL[menuSelection.effort] ?? menuSelection.effort) : null;
  const permission = PERMISSION_MODES.find((m) => m.id === menuSelection.mode);
  const modeText = permission?.label ?? menuSelection.mode;
  const teamDraft = parseSwarmCommand(text);
  const swarmDraftActive = teamDraft !== null;
  const teamUndescribed = swarmAllowed && teamDraft?.goal === "" && !hasImages;
  // Asked for on a machine or a VM without teams, Team mode comes on once the reader picks a place that has them.
  useEffect(() => {
    if (!teamWanted || !swarmAllowed) return;
    setTeamWanted(false);
    setText((now) => (parseSwarmCommand(now) !== null ? now : toggleSwarmSlashPrefix(now)));
  }, [teamWanted, swarmAllowed]);

  const firstName = account.state === "signed-in"
    ? (account.identity?.name?.trim().split(/\s+/)[0] || null)
    : null;
  const homeGreeting = firstName
    ? `Hey ${firstName}, what should we build today?`
    : "What should we build today?";

  // What fits this project now. A project elsewhere cannot be looked into from here, so it gets the general ones.
  const topEntries = useTopEntries(!remote && !projectless && project ? project.path : null);
  const starters = starterTasks({
    project: projectless ? null : remote ? { kind: "git" } : project ?? null,
    status: remote ? null : status,
    entries: remote ? null : topEntries,
    worked: !remote && !!project && (store.sessions ?? []).some((session) => session.projectPath === project.path && !session.archived),
  });

  const pickStarterPrompt = (item: StarterTask) => {
    updateText(item.prompt);
    const tokenStart = item.selectToken ? item.prompt.indexOf(item.selectToken) : -1;
    const start = tokenStart >= 0 ? tokenStart : item.prompt.length;
    const end = tokenStart >= 0 && item.selectToken ? tokenStart + item.selectToken.length : item.prompt.length;
    setCaret(end);
    starterRafRef.current = requestAnimationFrame(() => {
      starterRafRef.current = null;
      const el = ref.current;
      if (!el || el.value !== item.prompt) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(start, end);
    });
  };

  // Centered monochrome emblem + greeting in full-screen Home / New Session view.
  const greeted = !compact && !modal;
  const greeting = useMemo(() => greeted && (
    <header className={cn("flex flex-col items-center text-center", !desk && "mb-7")} data-testid="new-session-heading">
      <TerminalXEmblem className="mb-3 size-10 text-foreground" />
      <h1 className="text-title text-balance text-foreground">
        {homeGreeting}
      </h1>
    </header>
  ), [greeted, homeGreeting, desk]);
  // In a low window the box is one line until somebody presses it or writes, while the desk has something to show: the
  // room is needed for that. That it has the focus from the start says nothing, it always has.
  const lowWindow = useMediaQuery("(max-height: 640px)");
  const [boxPressed, setBoxPressed] = useState(false);
  const [deskBusy, setDeskBusy] = useState(false);
  // In a very low page the desk and the box scroll as one, and the field that takes the focus as it is drawn has just
  // scrolled itself into sight. The page opens at its first sentence.
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (page.current) page.current.scrollTop = 0; }, []);
  const oneLine = deskBusy && lowWindow && !boxPressed && !text && !busy && !picked && !hasImages;
  const deskPage = useMemo(() => desk?.(greeting, { field: ref, onBusy: setDeskBusy }), [desk, greeting]);

  if (launchProgress) return <div className={cn("flex min-h-64 flex-col", !modal && "h-full")}><CloudStartSession start={launchProgress} /></div>;

  return (
    <div ref={page} className={cn("relative flex min-h-0 flex-col", !modal && "h-full overflow-hidden", desk && "[@media(max-height:420px)]:overflow-y-auto")} data-quick-start={quick ? "" : undefined}>
      {deskPage}
      <div
        className={cn(
          "@container relative flex min-h-0 flex-col",
          // Under the desk it is as high as it needs to be, up to most of a low window, where it scrolls.
          desk ? "max-h-[75%] shrink-0 [@media(max-height:420px)]:max-h-none [@media(max-height:420px)]:overflow-visible" : "flex-1",
          // There the page and the box scroll as one, and the field's own focus would open the page at its end: as one
          // line the box stays in sight instead.
          oneLine && "[@media(max-height:420px)]:sticky [@media(max-height:420px)]:bottom-0 [@media(max-height:420px)]:z-10 [@media(max-height:420px)]:bg-background",
          !modal && "overflow-y-scroll scrollbar-gutter-stable scrollbar-visible",
          modal ? "" : compact ? "justify-center p-3" : "",
        )}
      >
        <div className={cn("mx-auto w-full max-w-[var(--conversation-max-width,780px)]", !compact && !modal && (desk ? "px-6 pt-2 pb-4 @max-[520px]:px-3.5" : "my-auto px-6 py-8 @max-[520px]:px-3.5"))}>
          {!desk && greeting}
          <DictationStatus dictation={dictation} />

          {/* One surface: where it runs at the top, the prompt, then how it runs. Only spacing keeps them apart. */}
          <div
            className={cn(
              "relative overflow-hidden rounded-composer border border-hairline-strong bg-composer shadow-(--shadow-composer) transition-[border-color,box-shadow] focus-within:border-foreground/20",
              currentSwarmProblem && "border-destructive/70 focus-within:border-destructive/70",
              attach.dragging && "border-accent/60 ring-2 ring-inset ring-accent/35",
            )}
            data-composer-box
            data-one-line={oneLine || undefined}
            onClick={oneLine ? () => setBoxPressed(true) : undefined}
            {...attach.dropZoneProps}
          >
            <DropHint dragging={attach.dragging} mentionFiles={attachAnyFile} />

            {/* Where: the computer, the project, the branch it starts from, and what was picked to start from. */}
            <div className={cn("flex min-h-9 flex-wrap items-center gap-0.5 px-2 pt-2", oneLine && "hidden")} data-testid="new-session-header">
              {whereMenu}
              {machine ? (
                <>
                  <MachineProjectMenu draft={machine} disabled={busy} />
                  {!isGit ? (
                    machine.project ? (
                      <span className="flex items-center gap-1.5 px-2 text-support text-muted-foreground" title="Agents, terminals, and files are available. Git features require a repository.">
                        <FolderOpen className="size-3.5" /> No Git
                      </span>
                    ) : null
                  ) : useWorktree ? (
                    <MachineBranchMenu draft={machine} base={machineBase} onBase={setMachineBase} disabled={busy} />
                  ) : (
                    <span className="flex min-w-0 items-center gap-1.5 px-2 text-support text-muted-foreground" data-testid="machine-current-branch">
                      <GitBranch className="size-3.5 shrink-0" />
                      <span className="truncate font-mono">{machine.project?.defaultBranch ?? "current branch"}</span>
                    </span>
                  )}
                </>
              ) : projectless ? (
                <DropdownMenu {...folderMenu.root}>
                  <DropdownMenuTrigger asChild {...folderMenu.trigger}>
                    <button type="button" className={projectButton} title={quickCwd ?? (quick ? "A scratch folder made for this chat" : "The shared folder for ordinary chats")} aria-label="Working directory">
                      {quickCwd ? <FolderOpen className="size-3.5 text-muted-foreground" /> : <MessageCircle className="size-3.5 text-muted-foreground" />}
                      <span className="truncate">{quickCwd ? basename(quickCwd) : defaultFolder}</span>
                      <ChevronDown className="size-3 shrink-0 text-faint" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="max-w-[18rem]">
                    <DropdownMenuLabel>Runs in</DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setQuickCwd(null)}>
                      <MessageCircle />
                      <span>{defaultFolder}</span>
                      <span className="ml-auto pl-3 text-support text-faint">default</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void pickQuickFolder()}>
                      <FolderOpen />
                      <span>Choose folder…</span>
                    </DropdownMenuItem>
                    <div role="note" className="px-2 pb-1 pt-1 text-support leading-snug text-muted-foreground">
                      A folder you choose is used as it is. It is not added as a project.
                    </div>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <DropdownMenu {...projectMenu.root}>
                  <DropdownMenuTrigger asChild {...projectMenu.trigger}>
                    <button type="button" className={projectButton} data-testid="project-chip">
                      {cloud ? <Cloud className="size-3.5 shrink-0 text-muted-foreground" /> : <Folder className="size-3.5 shrink-0 text-muted-foreground" />}
                      <span className="truncate">{cloud ? (cloud.project?.fullName ?? "Cloud project") : (project?.name ?? "Add project")}</span>
                      <ChevronDown className="size-3 shrink-0 text-faint" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    ref={projectMenuContentRef}
                    align="start"
                    data-custom-digit-menu=""
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-60 overflow-y-auto scrollbar-thin"
                    onPointerMoveCapture={keepProjectSearchFocus}
                    onKeyDown={(event) => focusProjectSearchOnArrowUp(event, projectMenuContentRef, projectSearchRef)}
                  >
                    <ProjectPickerSearch
                      query={projectQuery}
                      onQueryChange={setProjectQuery}
                      inputRef={projectSearchRef}
                      menuContentRef={projectMenuContentRef}
                      testId="project-picker-search"
                      onEnter={() => {
                        const firstLocal = filteredLocalProjects[0];
                        if (firstLocal) {
                          selectLocalProject(firstLocal.path);
                          projectMenu.setOpen(false);
                          return;
                        }
                        const firstCloud = filteredCloudChoices
                          .filter((section) => section.mayStart === true)
                          .flatMap((section) => section.projects)
                          .find((choice) => choice.selected);
                        if (firstCloud) {
                          startCloudSessionIn(firstCloud.key);
                          projectMenu.setOpen(false);
                        }
                      }}
                    />
                    {/* A heading only over something: no "Local" above nothing when there are no local projects. */}
                    {filteredLocalProjects.length > 0 && <DropdownMenuLabel>{filteredCloudChoices.length || cloudChoices.length ? "Local" : "Projects"}</DropdownMenuLabel>}
                    {filteredLocalProjects.map((p) => (
                      <DropdownMenuItem
                        key={p.path}
                        data-project-option=""
                        onPointerLeave={keepProjectSearchFocus}
                        onSelect={() => selectLocalProject(p.path)}
                      >
                        {p.kind === "folder" ? <FolderOpen /> : <FolderGit2 className={cn(p.path === project?.path && "text-foreground")} />}
                        <span className="truncate">{p.name}</span>
                      </DropdownMenuItem>
                    ))}
                    {filteredCloudChoices.map((section, index) => (
                      <DropdownMenuGroup key={section.orgId} aria-label={`${section.orgName} cloud projects`}>
                        {(index > 0 || filteredLocalProjects.length > 0) && <DropdownMenuSeparator />}
                        <DropdownMenuLabel>{section.orgName} cloud</DropdownMenuLabel>
                        {/* A member's cloud projects are listed but not startable: the server keeps new cloud sessions for owners and admins. */}
                        {section.mayStart === false && (
                          // Helper text, not a section header: sentence case, as the reason reads everywhere else.
                          <div role="note" className="max-w-64 px-2 pb-1 text-support leading-snug text-muted-foreground" data-testid="cloud-start-locked">
                            {NEW_SESSION_ADMIN_REASON}.
                          </div>
                        )}
                        {section.projects.map((choice) => (
                          <DropdownMenuItem
                            key={choice.key}
                            data-project-option=""
                            disabled={!choice.selected || section.mayStart !== true}
                            title={section.mayStart === false ? NEW_SESSION_ADMIN_REASON : undefined}
                            onPointerLeave={keepProjectSearchFocus}
                            onSelect={() => startCloudSessionIn(choice.key)}
                          >
                            <Cloud className={cn(choice.key === cloud?.project?.key && "text-foreground")} />
                            <span className="truncate">{choice.fullName}</span>
                            {choice.blank && <span className="ml-auto pl-3 text-support text-faint">no repo</span>}
                          </DropdownMenuItem>
                        ))}
                        {section.projects.length === 0 && <DropdownMenuItem disabled>No cloud projects yet</DropdownMenuItem>}
                      </DropdownMenuGroup>
                    ))}
                    {trimmedProjectQuery && filteredLocalProjects.length === 0 && filteredCloudChoices.length === 0 && (
                      <p className="px-2.5 py-2 text-support text-muted-foreground" data-testid="project-picker-empty">No matching projects.</p>
                    )}
                    {(filteredLocalProjects.length > 0 || filteredCloudChoices.length > 0 || Boolean(trimmedProjectQuery)) && <DropdownMenuSeparator />}
                    <DropdownMenuItem onPointerLeave={keepProjectSearchFocus} onSelect={pickProject}>
                      <FolderOpen />
                      <span>Add a project…</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onPointerLeave={keepProjectSearchFocus} onSelect={() => openProjectStart("github")}>
                      <FolderGit2 />
                      <span>Open GitHub project…</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onPointerLeave={keepProjectSearchFocus} onSelect={() => openProjectStart("quick")}>
                      <Zap />
                      <span>Quick start…</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {/* Branch pill right beside the project pill. */}
              {machine ? null : localGit && project && !preset?.cwd && useWorktree && !pullRequest && !checkoutBranch ? (
                <BaseBranchMenu
                  projectPath={project.path}
                  value={preset?.fromBranch ?? repoDefaultBase ?? "main"}
                  defaultBranch={repoDefaultBase ?? "main"}
                  onChange={(branch) => startSessionIn(project.path, null, branch)}
                  disabled={busy}
                />
              ) : localGit && (pullRequest || checkoutBranch) ? null : cloud && !projectless && !cloud.project?.blank && isGit && useWorktree && cloudPlan?.kind === "reuse" && !!cloudPlan.repository && cloudReuseConnected && cloudModelClient?.hasCapability("git/1") && cloudModelClient?.hasCapability("session-base/1") ? (
                <>
                  {branchInfo}
                  <BaseBranchMenu
                    projectPath=""
                    value={cloudBase ?? cloudFallbackBranch}
                    defaultBranch={cloudFallbackBranch}
                    onChange={(branch) => setCloudBase(branch === cloudFallbackBranch ? null : branch)}
                    disabled={busy}
                    loadBranches={async () => {
                      const only = (name: string): BranchInfo => ({ name, current: false, remote: false });
                      if (!cloudModelClient) return [only(cloudFallbackBranch)];
                      const repo = cloudBranchesRepo(cloudPlan.repository?.directory);
                      let result: { branches: BranchInfo[]; current: string | null; defaultBranch: string | null };
                      try {
                        result = await cloudModelClient.call("git.branches", repo ? { repo } : {});
                      } catch (err) {
                        if (repo) result = await cloudModelClient.call("git.branches", {});
                        else throw err;
                      }
                      const listedDefault = result.defaultBranch?.trim() || null;
                      const listed = listedDefault ?? cloudFallbackBranch;
                      setCloudDefaultBranch(listedDefault);
                      const localBranches = result.branches.filter((branch) => !branch.remote);
                      return localBranches.some((branch) => branch.name === listed) ? localBranches : [only(listed), ...localBranches];
                    }}
                    title="The branch the new worktree is made from"
                    testId="cloud-branch"
                  />
                </>
              ) : (
                branchInfo
              )}
              {placement.startsNew && cloud?.project && <CloudPlacementChips
                orgName={cloud.orgName}
                quote={placement.quote}
                checkingPrice={placement.checkingPrice}
                accessMode={accessMode}
                onAccessMode={(next) => setVisibility({ orgId: cloud.project!.orgId, mode: next })}
                disabled={busy}
              />}
              {/* StartFromPicker stays mounted without adding visible tray clutter; shows a removable badge only once something is picked. */}
              {localGit && project && (
                <div className={cn("flex min-w-0 items-center gap-1.5", (picked || (orchestrateAgain && orchestrateShown)) && "ml-auto")}>
                  {orchestrateAgain && orchestrateShown && (
                    // An Orchestrate start that failed came back: Create orchestrates again until this is removed.
                    <div className="flex h-7 shrink-0 items-center rounded-md bg-info/10 text-body text-info" data-testid="picked-orchestrate" title={ORCHESTRATE_TITLE}>
                      <span className="flex h-full items-center gap-1.5 pl-2 pr-1">
                        <Zap className="size-[13px] shrink-0" aria-hidden />
                        Plan a run
                      </span>
                      <button type="button" aria-label="Remove Plan a run" disabled={busy} onClick={() => setOrchestrateAgain(false)} className="flex h-full shrink-0 items-center rounded-r-md pl-1 pr-1.5 outline-none hover:bg-info/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
                        <X className="size-3" aria-hidden />
                      </button>
                    </div>
                  )}
                  <StartFromPicker
                    projectPath={project.path}
                    defaultBranch={preset?.fromBranch ?? repoDefaultBase ?? "main"}
                    initialTab={startFromTab}
                    open={startFromOpen}
                    onOpenChange={setStartFromOpen}
                    onBranch={pickBranch}
                    onIssue={pickIssue}
                    onPr={pickPr}
                    onSession={selectSession}
                    disabled={busy}
                    picked={
                      picked ? (
                        <div className="flex h-7 min-w-0 max-w-[17rem] items-center rounded-md bg-info/10 text-body text-info" data-start-pick data-testid={picked.testId}>
                          <button type="button" aria-label="Start from" title={picked.text} disabled={busy} onClick={() => openStartFrom("prs")} className="flex h-full min-w-0 items-center gap-1.5 rounded-l-md pl-2 pr-1 outline-none hover:bg-info/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
                            {picked.icon}
                            <span className="min-w-0 truncate">{picked.text}</span>
                          </button>
                          <button type="button" aria-label={picked.remove} disabled={busy} onClick={picked.clear} className="flex h-full shrink-0 items-center rounded-r-md pl-1 pr-1.5 outline-none hover:bg-info/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
                            <X className="size-3" aria-hidden />
                          </button>
                        </div>
                      ) : <span className="size-0" aria-hidden />
                    }
                  />
                </div>
              )}
            </div>

            {outsideCode && !remote && (
              <p role="note" data-testid="outside-code-start" className="px-4 pb-1.5 text-support text-muted-foreground">
                This is code from <span className="text-foreground">{outsideCode}</span>. Setup, Git hooks, the project's Claude and Codex settings and private files wait until you run the setup there, the agent asks before it acts, and Auto PR starts off.
              </p>
            )}

            {teamWanted && !swarmAllowed ? (
              <p role="status" data-testid="new-team-unavailable" className="px-4 pt-1.5 text-support text-muted-foreground">
                There are no teams {machine ? `on ${machine.name}` : "in this VM"} yet. Pick a project on this computer to start one.
              </p>
            ) : teamUndescribed && (
              <p role="note" data-testid="new-team-hint" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-1.5 text-support text-muted-foreground">
                {projectless && !quickCwd
                  ? <>A team works in a project. Add one first.<Button type="button" size="xs" variant="secondary" disabled={busy} onClick={() => void pickProject()}>Add a project…</Button></>
                  : "A main agent splits the task and starts the others."}
              </p>
            )}

            <div className="relative">
              <div className="relative px-4 pb-1.5 pt-2">
                {prMention.menu}
                {slashPicker.menu}
                {picker.menu}
                <AttachmentChips attach={attach} />
                {attach.notice && (
                  <p className="mb-1.5 text-body text-warning" role="status" data-testid="new-session-attach-notice">
                    {attach.notice}
                  </p>
                )}
                <div className="relative min-w-0">
                {commandChip.overlay}
                {/* The box holds the command, so its own placeholder does not show: the question stands where the task begins. */}
                {teamUndescribed && !/\S\s*\n/.test(text) && (
                  <span aria-hidden data-testid="new-team-question" className="pointer-events-none absolute inset-x-0 top-0 block overflow-hidden text-body leading-6 text-ellipsis whitespace-pre" style={commandChip.textStyle}>
                    <span className="invisible">{text.replace(/\s*$/, " ")}</span><span className="text-placeholder">What should the team do?</span>
                  </span>
                )}
                <textarea
                  ref={ref}
                  autoFocus
                  aria-label="Prompt"
                  aria-invalid={!!currentSwarmProblem || undefined}
                  aria-describedby={currentSwarmProblem ? "new-session-swarm-problem" : undefined}
                  aria-description={teamUndescribed ? "What should the team do?" : undefined}
                  disabled={busy}
                  data-new-session-prompt
                  {...textProps}
                  value={text}
                  onFocus={() => preloadChatChunks()}
                  onChange={(e) => { void preloadChatChunksNow(); updateText(e.target.value); setCaret(e.target.selectionStart); }}
                  onSelect={(e) => {
                    setCaret(e.currentTarget.selectionStart);
                    commandChip.onSelect(e);
                  }}
                  onScroll={commandChip.onScroll}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (prMention.onKeyDown(e) || slashPicker.onKeyDown(e) || picker.onKeyDown(e) || commandChip.onKeyDown(e)) return;
                    // Escape takes back what Start from picked before it closes the form.
                    if (e.key === "Escape" && picked && !busy) {
                      e.preventDefault();
                      e.stopPropagation();
                      picked.clear();
                      return;
                    }
                    if (matchesShortcut(e.nativeEvent, "composer.pastePaths")) {
                      e.preventDefault();
                      void attach.pasteCopiedPaths();
                      return;
                    }
                    if (prefs.aiEditor && aiEditorBackend && text.trim() && !busy && !dictation.dictating && matchesShortcut(e.nativeEvent, "composer.aiEditor")) {
                      e.preventDefault();
                      setAiEditorOpen(true);
                      return;
                    }
                    if (matchesShortcut(e.nativeEvent, "composer.send")) {
                      e.preventDefault();
                      void create();
                    } else if (matchesShortcut(e.nativeEvent, "composer.newLine") && e.key !== "Enter") {
                      e.preventDefault();
                      insertNewLine(e.currentTarget);
                    }
                  }}
                  rows={oneLine ? 1 : compact ? 2 : 3}
                  placeholder={
                    machine && !machine.project
                      ? `Add a project on ${machine.name} to get started`
                      : issue
                        ? "Add notes for the agent (optional)"
                        : "Ask anything, @ to mention, / for actions"
                  }
                  style={commandChip.textStyle}
                  className="block w-full resize-none bg-transparent text-body leading-6 outline-none placeholder:text-placeholder"
                />
                </div>
                {setupCommand && (
                  <p className="mt-2 flex min-w-0 items-center gap-2 pb-1 text-support text-muted-foreground" data-testid="setup-script-line">
                    <FileCode2 className="size-[13px] shrink-0" aria-hidden />
                    <span className="min-w-0 truncate">
                      Setup script found · <code className="font-mono text-foreground">{setupCommand}</code> runs by itself in each new worktree, without asking
                    </span>
                  </p>
                )}
              </div>

              {/* How: what to add, the model, Auto PR; then permissions, the microphone and send. */}
              <div className={cn("flex flex-wrap items-center gap-1 px-2.5 pb-2.5 pt-1", oneLine && "hidden")} data-testid="new-session-toolbar">
                {attachAllowed && <AttachButton attach={attach} disabled={busy} hideButton />}
                <Popover.Root open={plusMenuOpen} onOpenChange={setPlusMenuOpen}>
                  <WithTooltip label="Add context and options" side="top">
                    <Popover.Trigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Add context and options"
                        data-testid="new-session-add-context"
                        className="relative size-7 shrink-0 rounded-[9px] text-muted-foreground hover:bg-veil-raised hover:text-foreground"
                        disabled={busy}
                      >
                        <Plus className="size-4" />
                      </Button>
                    </Popover.Trigger>
                  </WithTooltip>
                  <Popover.Portal>
                    <Popover.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
                      side="top"
                      align="start"
                      sideOffset={8}
                      collisionPadding={12}
                      sticky="always"
                      data-testid="new-session-plus-popover"
                      className="z-(--z-menu) w-80 max-w-[calc(100vw-2rem)] max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] overflow-y-auto overscroll-contain scrollbar-thin rounded-[14px] bg-popover p-1.5 text-body text-popover-foreground shadow-elevated hairline outline-none motion-safe:data-[state=open]:animate-menu-in"
                    >
                      {attachAllowed && <PlusRow icon={Paperclip} label={attachAnyFile ? "Attach files or images" : "Attach images"} data-testid="new-session-attach-action" onClick={() => { setPlusMenuOpen(false); void attach.chooseFiles(); }} />}
                      {(remote ? !!remoteFiles : projectless ? !!quickCwd : !!project) && (
                        <PlusRow icon={AtSign} label="Mention a file" hint="@" data-testid="new-session-mention-trigger" onClick={() => { setPlusMenuOpen(false); picker.startMention(); }} />
                      )}
                      <PlusRow icon={SlashSquare} label="Slash commands" hint="/" data-testid="new-session-slash-trigger" onClick={() => { setPlusMenuOpen(false); slashPicker.startSlash(); }} />

                      {((localGit && project) || swarmAllowed) && <div className="mx-2.5 my-1.5 border-t border-hairline" />}
                      {localGit && project && (
                        <>
                          <PlusRow icon={GitPullRequestArrow} label="Start from a pull request or branch…" data-testid="start-from-menu-item" onClick={() => { setPlusMenuOpen(false); openStartFrom("prs"); }} />
                          <PlusRow icon={CircleDot} label="Start from an issue…" data-testid="issue-chip" onClick={() => { setPlusMenuOpen(false); openStartFrom("issues"); }} />
                          {orchestrateShown && <PlusRow icon={Zap} label="Plan a run" title={ORCHESTRATE_TITLE} disabled={!canSend} data-testid="orchestrate-menu-item" onClick={() => { setPlusMenuOpen(false); void create(true); }} />}
                        </>
                      )}
                      {swarmAllowed && (
                        <PlusRow icon={Network} label="Team mode" title="Splits the task between several agents" on={swarmDraftActive} data-testid="new-session-option-swarm"
                          onClick={() => {
                            setPlusMenuOpen(false);
                            const next = toggleSwarmSlashPrefix(text);
                            updateText(next);
                            setSwarmError(null);
                            ref.current?.focus({ preventScroll: true });
                            requestAnimationFrame(() => {
                              ref.current?.setSelectionRange(next.length, next.length);
                              setCaret(next.length);
                            });
                          }}
                        />
                      )}

                      {!projectless && isGit && ((!preset?.cwd && (cloud || (machine && !!machine.project) || (project && !pullRequest && !checkoutBranch))) || compact) && (
                        <>
                          <div className="mx-2.5 my-1.5 border-t border-hairline" />
                          <div className="flex flex-col gap-2 px-2.5 py-1" data-testid="worktree-section">
                            {!preset?.cwd && (cloud || (machine && !!machine.project) || (project && !pullRequest && !checkoutBranch)) && (
                              <label className="flex items-center justify-between gap-3 text-body">
                                <span className="min-w-0">
                                  <span className="block text-foreground">Work on a copy</span>
                                  <span className="block text-muted-foreground">
                                    {useWorktree
                                      ? "A new branch and folder, named after the task."
                                      : `Works directly on ${machine ? (machine.project?.defaultBranch ?? "the project's checkout") : cloud ? "the workspace's checkout" : (status?.branch ?? "the current branch")}.`}
                                  </span>
                                </span>
                                <Switch
                                  aria-label={machine ? "New worktree on the machine" : cloud ? "New worktree on the cloud VM" : "Start on a new branch in a worktree"}
                                  checked={!!useWorktree}
                                  onCheckedChange={(on) => {
                                    if (machine) setMachineUseWorktree(on);
                                    else if (cloud) setUseWorktree(on);
                                    else if (project) pickBranch(on ? { kind: "new" } : { kind: "open", cwd: project.path });
                                  }}
                                />
                              </label>
                            )}
                            {/* With room, Auto PR has a button of its own in the row below. */}
                            {compact && <PipelineLaunchControls launch={pipelineLaunch} disabled={busy} plain />}
                          </div>
                        </>
                      )}

                      {onOpenSettings && (
                        <>
                          <div className="mx-2.5 my-1.5 border-t border-hairline" />
                          <PlusRow icon={Settings} label="Manage agents" onClick={() => { setPlusMenuOpen(false); onOpenSettings("agents"); }} />
                          <PlusRow icon={Keyboard} label="Keyboard shortcuts" onClick={() => { setPlusMenuOpen(false); onOpenSettings("shortcuts"); }} />
                        </>
                      )}
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>

                {/* Quiet Model selector right beside +. */}
                <DropdownMenu modal={false} {...modelMenu.root}>
                  <DropdownMenuTrigger asChild {...modelMenu.trigger}>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="agent-menu"
                      aria-label={`${modelText}${effortText ? ` ${effortText}` : ""}${menuSelection.account ? ` on ${menuSelection.account.label}` : ""}`}
                      title={`${menuSelection.harness?.name ?? "Agent"}${menuSelection.account ? ` · ${menuSelection.account.label}` : ""} · ${modeText}`}
                      className="flex h-8 min-w-0 items-center gap-1.5 rounded-[9px] px-2 text-body text-muted-foreground outline-none transition-colors hover:bg-(--control) hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                    >
                      {menuSelection.harness && <AgentMark id={menuSelection.harness.id} className="size-3.5 shrink-0" decorative brand />}
                      <span className="truncate font-medium text-foreground/90" data-testid="agent-model">{modelText}</span>
                      {effortText && <span className="shrink-0 text-muted-foreground" data-testid="agent-effort">{effortText}</span>}
                      {menuSelection.account && <span className="min-w-0 max-w-[9rem] truncate text-support text-muted-foreground" data-testid="agent-account">{menuSelection.account.label}</span>}
                      <ChevronDown className="size-3 shrink-0 text-faint" />
                    </button>
                  </DropdownMenuTrigger>
                  <ComposerModelMenuContent>
                    <AgentModelMenu
                      context="new"
                      current={{
                        provider: menuSelection.harness?.id ?? "",
                        model: menuSelection.modelId || null,
                        effort: menuSelection.effort ?? null,
                        fast: false,
                      }}
                      agents={newSessionMenuAgents}
                      models={menuSelection.models}
                      allChoices={allNewSessionChoices}
                      efforts={menuSelection.model?.efforts ?? []}
                      allowDefaultEffort={menuSelection.allowDefaultEffort}
                      defaultEffort={menuSelection.model?.defaultEffort ?? null}
                      modelRowValue={modelText}
                      disabled={busy}
                      accountSection={
                        menuSelection.harness && menuSelection.accounts && menuSelection.account
                          ? {
                              label: menuSelection.account.label,
                              content: (
                                <AccountRadioItems
                                  accounts={menuSelection.accounts.accounts}
                                  value={menuSelection.account.id}
                                  onValueChange={menuSelection.selectAccount}
                                />
                              ),
                            }
                          : null
                      }
                      query={modelQuery}
                      onQueryChange={setModelQuery}
                      searchInputRef={modelSearchRef}
                      onPickAgent={(id) => {
                        const agent = newSessionMenuAgents.find((a) => a.id === id);
                        if (agent?.setup) setSetupPick(id);
                        else menuSelection.selectHarness(id);
                      }}
                      onPickModel={menuSelection.selectModel}
                      onPickEffort={(v) => menuSelection.selectEffort(v ?? "")}
                      onSwitch={pickModelChoice}
                      onClose={() => modelMenu.root.onOpenChange(false)}
                    />
                  </ComposerModelMenuContent>
                </DropdownMenu>

                {vendorCloudChoice && harness && (
                  <RunLocationPicker
                    harness={vendorCloudActive ? vendorCloudChoice : harness.id}
                    disabled={busy}
                    onChange={(next) => setVendorCloudRun(isVendorCloudHarness(next))}
                    testId="new-session-run-location"
                  />
                )}

                {!remote && harness && !available && (
                  <span className="min-w-0 truncate text-body text-warning" title={harness.installHint || undefined}>
                    {harness.name} isn't installed
                  </span>
                )}

                {!projectless && !compact && <LaunchAutoPrMenu launch={pipelineLaunch} project={remote ? undefined : project ?? undefined} disabled={busy} />}

                <div className="ml-auto flex shrink-0 items-center gap-1">
                  {!vendorCloudActive && (
                    <ComposerPermissionMenu
                      picked={permission?.id ?? null}
                      reported={menuSelection.mode}
                      label={modeText}
                      disabled={busy}
                      heading="What it may do without asking"
                      settingsMode={prefs.lastMode}
                      bypassHint={claudeRootModeHint(machine?.machine?.runsAs, harness?.id)}
                      onChoose={menuSelection.selectMode}
                      testId="new-session-permission-mode"
                    />
                  )}
                  {/* It edits what is written, so it comes with the first words. */}
                  {prefs.aiEditor && (aiEditorOpen || !!text.trim()) && (
                    <Suspense fallback={null}>
                      <ComposerAiEditor
                        draft={text}
                        backend={aiEditorBackend}
                        open={aiEditorOpen}
                        onOpenChange={setAiEditorOpen}
                        disabled={busy || !aiEditorBackend || dictation.dictating || !text.trim()}
                        reason={dictation.dictating ? "Finish dictating first" : !text.trim() ? "Type something to edit" : null}
                        canSend={canSend}
                        onApply={(edited) => {
                          updateText(edited);
                          setAiEditorOpen(false);
                          requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
                        }}
                        onApplyAndSend={(edited) => {
                          updateText(edited);
                          setAiEditorOpen(false);
                          void create(false, edited);
                        }}
                      />
                    </Suspense>
                  )}
                  <MicButton dictation={dictation} disabled={busy} />
                  {/* Clean circular → submit button on the right. */}
                  <button
                    type="button"
                    disabled={!canSend}
                    onClick={() => void create()}
                    aria-label={createLabel}
                    data-testid="new-session-create"
                    title={sendKeys ? `${createLabel} (${joinKeycaps(keycaps(sendKeys))})` : createLabel}
                    className={cn(
                      "tx-pressable flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-4",
                      canSend
                        ? "bg-accent text-accent-foreground shadow-button hover:bg-accent/90"
                        : "bg-(--control) text-faint",
                    )}
                  >
                    {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <ArrowUp aria-hidden />}
                  </button>
                </div>
              </div>
            </div>

            {/* Notices surface inside the outer card only when an error, missing agent, or cloud status occurs. */}
            <div className="space-y-2 px-3 pb-2 pt-2 empty:hidden" data-testid="new-session-notices">
              {!remote && !projectless && preset && !project && <p role="alert" className="text-body text-destructive">The requested project is no longer attached. Add it again or choose a project before sending.</p>}
              {/* One notice, for one agent, only when it is known missing or signed out (#1064): never a card per agent, nothing while checking. */}
              {setupTarget && (
                <AgentSetupNotice key={setupTarget.id} harness={setupTarget} value={readiness.values?.[setupTarget.id] ?? null} checking={readiness.checking || busy} blocking={!harness}
                  onDismiss={setupTarget.id === setupPick ? () => setSetupPick(null) : undefined} onRefresh={() => {
                  void Promise.all([readiness.refresh(), refreshHarnesses()]).catch(() => setError("Could not re-check installed agents. Try again."));
                }} />
              )}
              {cloud && starting && resuming && (
                <div data-testid="cloud-start-status">
                  <CloudResumeStatus orgId={resuming.orgId} workspaceId={resuming.workspaceId} askedAt={resuming.askedAt} title={starting} onStop={() => resuming.stop.abort()} />
                </div>
              )}
              {cloud && starting && !resuming && (
                <div className="flex items-center gap-2 text-support text-muted-foreground" role="status" data-testid="cloud-start-status">
                  {busy && <ProcessingMark tone="current" decorative className="size-3.5" />} {starting}
                </div>
              )}
              {/* The notice above already offers the install when it is for this agent. */}
              {!remote && harness && !available && setupTarget?.id !== harness.id && (
                <p className="text-support text-muted-foreground">
                  {harness.installHint
                    ? <>Install {harness.name} by running <code className="font-mono">{harness.installHint}</code></>
                    : <>Install {harness.name} with its <button type="button" className="underline" onClick={() => void openExternalWebUrl(harness.installUrl).catch((e) => setError(errorMessage(e)))}>setup guide</button>.</>}
                </p>
              )}
              {/* Reached with a role that changed meanwhile (demoted while drafting): Create is off, with the reason. */}
              {cloud && cloud.mayStart === false && (
                <div className="rounded-md bg-warning/10 px-3 py-2 text-body text-warning" role="note" data-testid="cloud-start-locked">
                  {NEW_SESSION_ADMIN_REASON}
                </div>
              )}
              {currentSwarmProblem && (
                <div
                  id="new-session-swarm-problem"
                  role="alert"
                  className="flex items-center gap-1.5 rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive"
                  data-testid="swarm-problem"
                >
                  <CircleAlert aria-hidden className="size-3 shrink-0" />
                  {currentSwarmProblem === "invalid_workers"
                    ? `The number of agents must be an integer between 1 and ${MAX_SWARM_WORKERS}.`
                    : "Type a goal after /swarm, like “/swarm build feature X --workers 3”"}
                </div>
              )}
              {displayError && (
                <div role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive">
                  {displayError} <AgentLoginsLink message={displayError} organizationId={errorOrg} className="ml-1 align-baseline text-foreground" />
                </div>
              )}
              {cloud && error && limitOrg && <RunningLimitNotice orgId={limitOrg} />}
              {cloud && error && pausedFor && (
                <AllowNewMachines
                  providers={pausedFor}
                  onAllowed={() => {
                    setPausedFor(null);
                    setError(null);
                    void createCloud();
                  }}
                />
              )}
            </div>
          </div>
          {machine && <MachineFormLine draft={machine} agentId={harness?.id ?? null} agentName={harness?.name ?? null} />}
          {placement.startsNew && cloud?.project && <CloudPlacementReadiness blocked={placement.blocked} orgId={cloud.project.orgId}
            orgName={cloud.orgName} agentName={harness?.name ?? "Agent"} onRecheck={placement.recheck}>
            {placement.pausedFor.length > 0 && <AllowNewMachines
              key={`${cloud.project.orgId}:${account.context?.revision ?? ""}`}
              providers={placement.pausedFor}
              onAllowed={placement.recheck}
            />}
            {runningLimitReached(cloud.project.orgId, catalog) && <RunningLimitNotice orgId={cloud.project.orgId} />}
          </CloudPlacementReadiness>}
          {placement.usageSummary && <p className="mt-2 px-1 text-support text-muted-foreground" data-testid="cloud-placement-usage">{placement.usageSummary}</p>}
          {cloudPlan?.kind === "create" && idleOptions && idleMinutes !== null && (
            <div className="mt-2 px-1" data-testid="cloud-idle-line">
              <IdleSuspendSelect choices={idleOptions.choices} value={idleMinutes} cap={idleOptions.cap} disabled={busy} onChange={setIdleChoice} testId="cloud-idle-suspend" />
            </div>
          )}
          {!compact && !modal && !(machine && !machine.project) && (
            // Gone once something is written: a suggestion would replace it. The row keeps its height, so nothing jumps.
            <div className={cn("mt-4 flex flex-wrap items-center justify-center gap-1 transition-opacity", text.trim() && "invisible opacity-0",
              // In a low window the room is the desk's: what waits comes before what could be begun.
              desk && "mt-2 [@media(max-height:640px)]:hidden")} data-testid="home-starter-prompts">
              {starters.map((item) => {
                const Icon = STARTER_ICONS[item.id];
                return (
                  <Button key={item.id} variant="ghost" size="sm" disabled={busy} title={item.note} data-testid={`home-starter-${item.id}`} onClick={() => pickStarterPrompt(item)}>
                    <Icon aria-hidden />{item.label}
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {whereShown && <AddMachineDialog open={addingMachine} onOpenChange={setAddingMachine} onPaired={() => void refreshPairedMachines()} />}
    </div>
  );
}


