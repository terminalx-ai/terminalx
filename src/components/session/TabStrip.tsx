import { useEffect, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { BOT_SUPPORTED_HARNESSES } from "@/components/bots/BotAgentPicker";
import { actingBotOf } from "@/lib/botChats";
import { ChevronDown, Globe, MessageSquarePlus, Plus, TerminalSquare } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { AsyncDropdownMenu, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, MenuShortcut, useCloseMenu } from "@/components/ui/menu";
import { AGENT_MODEL_MENU_CONTENT_CLASS, AgentModelMenu } from "@/components/models/AgentModelMenu";
import { useFormAgentPicker } from "@/components/models/useFormAgentPicker";
import { WithTooltip } from "@/components/ui/tooltip";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { closeEditor, isPanelEditor, isTabEditor, setLastFocused, useEditors } from "@/lib/editors";
import { useShortcut, useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, prettyModelId, useModels } from "@/lib/models";
import { usePickerModels } from "@/lib/cloudModels";
import { getPrefs, usePrefs } from "@/lib/prefs";
import { resolveDefaultNewTab, type NewTabPreset } from "@/lib/newTabPresets";
import { openBrowserTab } from "@/lib/browser";
import { showPanelDock } from "@/lib/panelRequests";
import { isShellPeer, paneRow, peerLabel, sessionOfPeer, useTabRow, type TabRow } from "@/lib/sessionTabs";
import { addTab, forkTab, getSessionStore, useSessionStore } from "@/lib/sessions";
import { showForkError, showForkSuccess } from "@/lib/forkNotices";
import { closeRowTabTelling, closeTabTelling, copyTabTranscript, openAgentTabTelling } from "@/components/session/TabMenu";
import { cloudAgentLabel } from "@/lib/cloudAgentLabel";
import { useRemoteTabRow } from "@/lib/remoteTabRow";
import { REMOTE_LOCAL_ONLY } from "@/lib/sessionBackend";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import type { ShortcutId } from "@/lib/shortcuts";
import { confirmCloseTab, moveTabBy, openTabAt, reopenClosedTab, stepTab } from "@/lib/tabActions";
import { openTerminal, selectSessionTab, type SelectedSessionTab } from "@/lib/terminal";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { MACHINE_LOCAL_ONLY } from "@/components/machines/MachineMessage";
import type { SessionEntry, TabEntry } from "@/types/session";
import { tabAccount, type ModelInfo } from "@/lib/api";
import { LOCAL_ACCOUNT, showsAccounts, type AgentAccount } from "@/lib/agentAccounts";
import { defaultLaunchForAgent, useAgentAccounts } from "@/lib/useSessionAgent";
import type { FavouriteModelSlot } from "@/lib/favouriteModels";
import { useModelLoadoutSlots } from "@/lib/modelLoadouts";
import type { FavouriteSlot } from "@/lib/prefs";
import { effectiveDefaultSlot } from "@/lib/modelDefaultsSync";

/** The preferences a new tab's starting model is read from. */
type LaunchDefaultsPrefs = { lastModel: Record<string, string>; lastEffort: Record<string, string | null>; favouriteModelSlots?: (FavouriteModelSlot | null)[]; favouriteSlots?: (FavouriteSlot | null)[] };

/** How old a tab mark's accounts may be before a newly drawn mark reads them again. */
const TAB_ACCOUNTS_MAX_AGE_MS = 30_000;

/**
 * The account `tab`'s agent runs on (#980), only when that agent has more
 * than one account; with one, `null` and nothing is drawn. A tab that never
 * named one, or ran on This Mac's login, is on This Mac's login: the launch
 * records any other account it resolved to.
 */
export function useTabAccount(tab: Pick<TabEntry, "harness">): AgentAccount | null {
  const view = useAgentAccounts(tab.harness, TAB_ACCOUNTS_MAX_AGE_MS);
  if (!view || !showsAccounts(view)) return null;
  const id = tabAccount(tab as TabEntry) ?? LOCAL_ACCOUNT;
  return view.accounts.find((account) => account.id === id) ?? null;
}

/** The first letter of an account's label, for its mark in the tab strip. */
function accountInitial(account: Pick<AgentAccount, "email" | "label">): string {
  return (account.email ?? account.label).trim().charAt(0).toUpperCase() || "?";
}

/*
 * A machine session's tab carries the label its machine names (PRO-408) and
 * is never looked up in this computer's accounts; a tab of this computer is.
 */
function AccountMark({ account }: { account: Pick<AgentAccount, "email" | "label"> }) {
  return (
    <span data-testid="tab-account-mark" role="img" aria-label={`On ${account.label}`} title={account.label}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-veil-raised text-support leading-none text-muted-foreground">
      {accountInitial(account)}
    </span>
  );
}

function AccountLabel({ account, className }: { account: Pick<AgentAccount, "label">; className?: string }) {
  return <span data-testid="tab-account-label" title={`This tab runs on ${account.label}`} className={className ?? "min-w-0 truncate text-support text-muted-foreground"}>{account.label}</span>;
}

function LocalTabAccountMark({ tab }: { tab: TabEntry }) {
  const account = useTabAccount(tab);
  return account ? <AccountMark account={account} /> : null;
}

function LocalTabAccountLabel({ tab, className }: { tab: TabEntry; className?: string }) {
  const account = useTabAccount(tab);
  return account ? <AccountLabel account={account} className={className} /> : null;
}

/** A small mark on a tab in the strip: which of its agent's accounts it runs on. Nothing with one account. */
export function TabAccountMark({ tab }: { tab: TabEntry }) {
  if (tab.accountLabel === undefined) return <LocalTabAccountMark tab={tab} />;
  return tab.accountLabel ? <AccountMark account={{ email: null, label: tab.accountLabel }} /> : null;
}

/** The tab's account by name, for its header. Nothing with one account. */
export function TabAccountLabel({ tab, className }: { tab: TabEntry; className?: string }) {
  if (tab.accountLabel === undefined) return <LocalTabAccountLabel tab={tab} className={className} />;
  return tab.accountLabel ? <AccountLabel account={{ label: tab.accountLabel }} className={className} /> : null;
}

/**
 * The "+" that opens the new-tab menu. The menu's trigger is the button itself
 * (not a wrapper), so a mouse click, an accessibility press and Return all
 * open it, and the button reports the menu's expanded state.
 */
function NewTabTrigger({ trigger }: { trigger: ReturnType<typeof useRowMenu>["trigger"] }) {
  return (
    <WithTooltip label="New tab" shortcut="session.newTab">
      <DropdownMenuTrigger asChild {...trigger}>
        <Button variant="ghost" size="icon-sm" aria-label="New tab">
          <Plus />
        </Button>
      </DropdownMenuTrigger>
    </WithTooltip>
  );
}

/**
 * Where the new-tab menu opens when nothing on screen opens it (⌘T with no
 * default set): under the top edge of the chat. It is a place, not a control.
 */
function NewTabAnchor() {
  return (
    <DropdownMenuTrigger asChild>
      <span aria-hidden className="pointer-events-none absolute left-1/2 top-0 size-0" />
    </DropdownMenuTrigger>
  );
}

/** Gives the keyboard back to what had it before a menu that no control opened; the menu's own trigger cannot take it. */
function useFocusBack(open: boolean) {
  const before = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && document.activeElement instanceof HTMLElement) before.current = document.activeElement;
  wasOpen.current = open;
  return useCallback((event: Event) => {
    event.preventDefault();
    before.current?.focus({ preventScroll: true });
  }, []);
}

/**
 * The "+" that opens a tab, and the tab shortcuts: new, close, next and
 * previous, by position (1 to 8 and the last), move left or right, and
 * reopen. They act on the workspace's row of tabs.
 *
 * `keysOnly` is the session view's: the keys and nothing to see. The center of
 * a session is its chats, so there they step through the chats of the pane in
 * use, and what is beside a chat is the right panel's to close. `everything`
 * is a view with no right panel, where shells and pages show in the center too
 * and files in its editor pane. `row` is the row as the view draws it.
 *
 * With `newTabs` false there is no "+" and no new-tab or new-browser-tab key,
 * and the keys that switch, move, close and reopen tabs stay (a bot's chat,
 * PRO-533: a new chat with the bot starts from its list of chats).
 */
export function TabActions({
  session,
  selected,
  cloud,
  onShowPorts,
  newTabs = true,
  keysOnly = false,
  everything = false,
  row,
}: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  cloud?: CloudSessionModel;
  /** A cloud session's "Ports and previews" (PRO-28); absent for anyone who may not use previews. */
  onShowPorts?: () => void;
  newTabs?: boolean;
  keysOnly?: boolean;
  everything?: boolean;
  row?: TabRow;
}) {
  if (cloud) return <CloudTabActions session={session} selected={selected} cloud={cloud} onShowPorts={onShowPorts} newTabs={newTabs} keysOnly={keysOnly} />;
  return <LocalTabActions session={session} selected={selected} newTabs={newTabs} keysOnly={keysOnly} everything={everything} drawn={row} />;
}

/** The tab shortcuts by position: 1 to 8, and the last tab. */
const TAB_POSITION_SHORTCUTS = ["session.tab1", "session.tab2", "session.tab3", "session.tab4", "session.tab5", "session.tab6", "session.tab7", "session.tab8"] as const satisfies readonly ShortcutId[];

/** One "switch to tab N" shortcut. The key is taken even when there is no tab there, so it is never typed into what has the focus. */
function TabPositionShortcut({ action, open }: { action: ShortcutId; open: () => void }) {
  useShortcut(action, open);
  return null;
}

/** The tabs of a pane that are in the center of the session: its chats, and with no right panel its shells and pages. */
function centerTabs(row: TabRow, everything: boolean): TabRow {
  return { ...row, tabs: row.tabs.filter((tab) => tab.kind === "agent" || (everything && tab.kind !== "review")) };
}

function LocalTabActions({ session, selected, newTabs, keysOnly, everything, drawn }: { session: SessionEntry; selected: SelectedSessionTab | null; newTabs: boolean; keysOnly: boolean; everything: boolean; drawn?: TabRow }) {
  // Tab shortcuts act within the pane that contains this window's selected tab.
  const whole = useTabRow(session);
  const pane = paneRow(drawn ?? whole, selected ? `${selected.kind}:${selected.id}` : null);
  const row = keysOnly ? centerTabs(pane, everything) : pane;
  const store = useSessionStore();
  const prefs = usePrefs();
  const editors = useEditors();
  // Files that are not tabs of the session (a cloud workspace's) are closed in their own pane.
  // With no right panel they all are in that pane, which shows its last one when none was picked.
  const inPane = editors.editors.filter((editor) => editor.sessionId === session.id && (everything ? !editors.collapsed[session.id] : !isTabEditor(editor) && !isPanelEditor(editor)));
  const hasEditors = inPane.length > 0;
  const activeEditor = (inPane.find((editor) => editor.id === editors.active[session.id]) ?? (everything ? inPane.at(-1) : undefined))?.id ?? null;
  useEffect(() => { if (selected?.kind !== "review") setLastFocused("chat"); }, [selected?.kind, selected?.id]);
  const picker = useRowMenu();
  const defaultTarget = resolveDefaultNewTab(prefs.defaultNewTab, store.harnesses, prefs.newTabPresets);
  // Read when a key is pressed, so the bindings are made once and not on every render.
  const now = useRef({ row, selected, hasEditors, activeEditor, lastFocused: editors.lastFocused, defaultTarget });
  now.current = { row, selected, hasEditors, activeEditor, lastFocused: editors.lastFocused, defaultTarget };
  const shown = () => now.current.row.tabs.find((tab) => tab.kind === now.current.selected?.kind && tab.id === now.current.selected.id);
  const openDefault = useCallback(() => {
    const target = now.current.defaultTarget;
    const currentSession = now.current.row.session;
    if (target.kind === "terminal") {
      void openLocalTab(currentSession, "terminal");
      return;
    }
    if (target.kind === "preset") {
      void openLocalPresetTab(currentSession, target.preset);
      return;
    }
    if (target.kind === "agent") {
      const currentPrefs = getPrefs();
      const defaults = defaultLaunchForAgent(target.harness, currentPrefs);
      void openAgentTabTelling(currentSession, target.harness, () =>
        addTab(currentSession.id, target.harness, defaults.model, defaults.effort, currentPrefs.lastMode),
      );
      return;
    }
    picker.setOpen(true);
  }, [picker.setOpen]);
  const closeActive = useCallback(() => {
    const { row, selected, hasEditors, activeEditor, lastFocused } = now.current;
    if (selected?.kind !== "review" && lastFocused === "editor" && hasEditors && activeEditor) {
      void closeEditor(activeEditor);
      return;
    }
    const active = shown();
    const harnessName = (id: string) => getSessionStore().harnesses.find((harness) => harness.id === id)?.name;
    if (!active) return;
    const label = peerLabel(active, row.layout, harnessName);
    void confirmCloseTab(active, label).then((may) => {
      // While it was asked, the tab may have ended by itself.
      const latest = now.current;
      if (may && latest.row.tabs.some((tab) => tab.key === active.key)) void closeTabTelling(row.session.id, active, latest.row.tabs, latest.selected, label);
    });
  }, []);
  const next = useCallback(() => stepTab(now.current.row, now.current.selected, 1), []);
  const previous = useCallback(() => stepTab(now.current.row, now.current.selected, -1), []);
  const openLast = useCallback(() => void openTabAt(now.current.row, now.current.row.tabs.length), []);
  const move = useCallback((how: "left" | "right") => {
    const active = shown();
    if (active) moveTabBy(now.current.row, active, how);
  }, []);
  const moveLeft = useCallback(() => move("left"), [move]);
  const moveRight = useCallback(() => move("right"), [move]);
  const reopen = useCallback(() => void reopenClosedTab(now.current.row).catch((error) => showError("Couldn’t reopen the tab", error)), []);
  const positions = useMemo(() => TAB_POSITION_SHORTCUTS.map((action, index) => ({ action, open: () => void openTabAt(now.current.row, index + 1) })), []);
  useShortcut("session.newTab", openDefault, { enabled: newTabs });
  useShortcut("session.closeTab", closeActive);
  useShortcut("session.nextTab", next);
  useShortcut("session.previousTab", previous);
  useShortcut("session.lastTab", openLast);
  useShortcut("session.moveTabLeft", moveLeft);
  useShortcut("session.moveTabRight", moveRight);
  useShortcut("session.reopenTab", reopen);
  useShortcut("session.newBrowserTab", useCallback(() => void openLocalTab(now.current.row.session, "browser"), []), { enabled: newTabs });
  useShortcut("session.forkTab", useCallback(() => {
    const active = shown();
    if (active?.kind === "agent" && !isShellPeer(active)) {
      void forkTab(sessionOfPeer(now.current.row.session.id, active), active.id).then(
        (forked) => showForkSuccess("tab", forked.turn, forked.note),
        showForkError,
      );
    }
  }, []));
  useShortcut("session.copyConciseTranscript", useCallback(() => {
    const active = shown();
    if (active?.kind !== "agent" || isShellPeer(active)) return;
    const owner = now.current.row.sessions.find((candidate) => candidate.id === active.sessionId) ?? now.current.row.session;
    const agentName = getSessionStore().harnesses.find((harness) => harness.id === active.tab.harness)?.name ?? active.tab.harness;
    void copyTabTranscript(owner, active.tab, "concise", agentName);
  }, []));

  const focusBack = useFocusBack(picker.open);
  const positionKeys = positions.map(({ action, open }) => <TabPositionShortcut key={action} action={action} open={open} />);
  if (!newTabs) return <>{positionKeys}</>;
  return (
    <AsyncDropdownMenu {...picker.root}>
      {positionKeys}
      {keysOnly ? <NewTabAnchor /> : defaultTarget.kind === "menu" ? (
        <NewTabTrigger trigger={picker.trigger} />
      ) : (
        <span className="inline-flex items-center">
          <WithTooltip label="New tab" shortcut="session.newTab">
            <Button variant="ghost" size="icon-sm" aria-label="New tab" onClick={openDefault}>
              <Plus />
            </Button>
          </WithTooltip>
          <DropdownMenuTrigger asChild {...picker.trigger}>
            <Button variant="ghost" size="icon-xs" aria-label="New tab menu" className="w-4 px-0 text-muted-foreground">
              <ChevronDown className="size-3" />
            </Button>
          </DropdownMenuTrigger>
        </span>
      )}
      <DropdownMenuContent align={keysOnly ? "center" : "start"} className="w-[290px] max-w-[calc(100vw-1rem)]" {...(keysOnly ? { onCloseAutoFocus: focusBack } : {})}>
        <LocalNewTabItems session={session} />
      </DropdownMenuContent>
    </AsyncDropdownMenu>
  );
}

/** What a new agent tab of `harness` starts with (PRO-381): the model and effort last picked, or the agent's default. */
/**
 * The saved model and effort a new tab on a cloud workspace starts with. On a
 * list that is only this computer's (`foreign`: the workspace has not said
 * what it runs) a pinned version may not run there, so only an alias is
 * carried; otherwise nothing, and the workspace uses its default (#1580).
 */
export function cloudTabModel(
  models: readonly ModelInfo[],
  foreign: boolean,
  harness: string,
  prefs: LaunchDefaultsPrefs,
): { model?: string; effort?: string } {
  const defaults = defaultLaunchForAgent(harness, prefs);
  const model = models.find((candidate) => candidate.harness === harness && candidate.id === defaults.model);
  if (foreign && !model?.alias) return {};
  return { model: model?.id, effort: defaults.effort ?? undefined };
}

export function newChatStartsWith(
  models: readonly ModelInfo[] | null | undefined,
  harness: string,
  prefs: LaunchDefaultsPrefs,
): string | null {
  const own = (models ?? []).filter((model) => model.harness === harness);
  const defaults = defaultLaunchForAgent(harness, prefs);
  const model = own.find((candidate) => candidate.id === defaults.model) ?? own.find((candidate) => candidate.isDefault);
  const effort = defaults.effort ?? model?.defaultEffort ?? null;
  const name = model?.label ?? (defaults.model ? prettyModelId(defaults.model) : null);
  return [name, effort ? EFFORT_LABEL[effort] ?? effort : null].filter(Boolean).join(" ") || null;
}

/**
 * What a local session's "New tab" offers (PRO-381, screen 03.29): a chat
 * with each installed agent, named for what it will start with, then a
 * terminal and a browser page.
 */
export function LocalNewTabItems({ session }: { session: SessionEntry }) {
  const store = useSessionStore();
  const models = useModels();
  const keys = useShortcutKeycaps();
  const prefs = usePrefs();
  // Subscribe to Quick Slots so Slot 1 edits refresh `newChatStartsWith`.
  useModelLoadoutSlots();
  const where = session.worktreeName ? "Same worktree" : "Same folder";
  const add = (harness: string) => {
    const prefs = getPrefs();
    const defaults = defaultLaunchForAgent(harness, prefs);
    return openAgentTabTelling(session, harness, () => addTab(session.id, harness, defaults.model, defaults.effort, prefs.lastMode));
  };
  const defaultTarget = resolveDefaultNewTab(prefs.defaultNewTab, store.harnesses, prefs.newTabPresets);
  // ⌘T opens the configured default, or this menu on its first chat when unset.
  const first = store.harnesses.find((harness) => harness.available)?.id;
  const newTabKeys = keys("session.newTab");
  return (
    <>
      <DropdownMenuLabel>New tab</DropdownMenuLabel>
      {store.harnesses.map((harness) => {
        const startsWith = harness.available ? newChatStartsWith(models, harness.id, prefs) : null;
        const showShortcut = defaultTarget.kind === "agent"
          ? defaultTarget.harness === harness.id
          : defaultTarget.kind === "menu" && harness.id === first;
        return (
          <DropdownMenuItem key={harness.id} disabled={!harness.available} onSelect={() => void add(harness.id)} aria-label={`${harness.name} chat`}>
            <AgentMark id={harness.id} decorative brand />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{harness.name} chat</span>
              <span className="block truncate text-support text-faint">{harness.available ? [where, startsWith].filter(Boolean).join(" · ") : "Not installed"}</span>
            </span>
            {showShortcut && newTabKeys.length ? <MenuShortcut keys={newTabKeys} /> : null}
          </DropdownMenuItem>
        );
      })}
      <NewChatPicker session={session} />
      <DropdownMenuItem onSelect={() => void openLocalTab(session, "terminal")}>
        <TerminalSquare /><span>Terminal</span>
        {defaultTarget.kind === "terminal" && newTabKeys.length ? <MenuShortcut keys={newTabKeys} /> : null}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void openLocalTab(session, "browser")}>
        <Globe /><span>Browser</span>
        {keys("session.newBrowserTab").length ? <MenuShortcut keys={keys("session.newBrowserTab")} /> : null}
      </DropdownMenuItem>
      {(prefs.newTabPresets?.length ?? 0) > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Presets</DropdownMenuLabel>
          {(prefs.newTabPresets ?? []).map((preset) => (
            <DropdownMenuItem
              key={preset.id}
              onSelect={() => void openLocalPresetTab(session, preset)}
              aria-label={preset.name}
            >
              <TerminalSquare />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{preset.name}</span>
                <span className="block truncate font-mono text-code text-faint">{preset.command}</span>
              </span>
              {defaultTarget.kind === "preset" && defaultTarget.preset.id === preset.id && newTabKeys.length ? (
                <MenuShortcut keys={newTabKeys} />
              ) : null}
            </DropdownMenuItem>
          ))}
        </>
      )}
    </>
  );
}

/**
 * "Chat with…": the shared model picker in the new-tab menu. Picking a
 * favourite, a model, an effort or another agent opens a chat on it; it starts
 * from what a new chat would. A new tab's Fast is set in its composer, so none
 * is offered here.
 */
function NewChatPicker({ session }: { session: SessionEntry }) {
  const closeMenu = useCloseMenu();
  const store = useSessionStore();
  const prefs = usePrefs();
  const models = useModels();
  const isBotSession = actingBotOf(session) !== null;
  const visibleHarnesses = useMemo(
    () => (isBotSession ? store.harnesses.filter((h) => BOT_SUPPORTED_HARNESSES.has(h.id.toLowerCase())) : store.harnesses),
    [isBotSession, store.harnesses],
  );
  const agents = useMemo(() => visibleHarnesses.map((h) => ({ id: h.id, name: h.name, available: h.available, disabled: !h.available })), [visibleHarnesses]);
  const preferredAgent = effectiveDefaultSlot(prefs)?.agent ?? prefs.lastAgent;
  const agent = visibleHarnesses.find((h) => h.available && h.id === preferredAgent)?.id ?? visibleHarnesses.find((h) => h.available)?.id ?? "";
  const startsWith = (id: string) => {
    const defaults = defaultLaunchForAgent(id, prefs);
    return { model: defaults.model, effort: defaults.effort ?? "" };
  };
  const open = (harness: string, model: string, effort: string) => {
    closeMenu?.();
    void openAgentTabTelling(session, harness, () => addTab(session.id, harness, model, effort || null, getPrefs().lastMode));
  };
  const picker = useFormAgentPicker({
    value: { agent, ...startsWith(agent) },
    onChange: (next, changed) => {
      const chosen = changed === "agent" ? { ...next, ...startsWith(next.agent) } : next;
      open(chosen.agent, chosen.model, chosen.effort);
    },
    agents,
    models,
    defaultModelLabel: "The agent's default model",
    // A favourite or search pick opens the chat, so the new-tab menu closes with it.
    onPicked: () => closeMenu?.(),
  });
  if (!agent) return null;
  return (
    <DropdownMenuSub onOpenChange={(open) => { if (!open) picker.resetQuery(); }}>
      <DropdownMenuSubTrigger data-testid="new-tab-picker">
        <MessageSquarePlus /><span>Chat with…</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={AGENT_MODEL_MENU_CONTENT_CLASS}>
        <AgentModelMenu
          {...picker.menu}
          onPickAgent={(id) => {
            const defaults = startsWith(id);
            open(id, defaults.model, defaults.effort);
          }}
          testIdPrefix="new-tab-picker"
        />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Open a saved command preset in a new terminal tab (PRO-192). */
export function openLocalPresetTab(session: SessionEntry, preset: NewTabPreset): Promise<boolean> {
  const key = `open:${session.id}:preset:${preset.id}`;
  return openTerminal(session.id, session.cwd, 100, 24, { title: preset.name, command: preset.command }).then(
    () => { dismissErrorKey(key); return true; },
    (error: unknown) => {
      showError(`Couldn't open preset “${preset.name}”`, error, {
        key,
        actions: [{ label: "Try again", icon: "retry", run: () => openLocalPresetTab(session, preset) }],
      });
      return false;
    },
  );
}

/** Open a terminal or a browser page in a local session; one that would not open says so, and can be tried again (PRO-291). */
export function openLocalTab(session: SessionEntry, kind: "terminal" | "browser"): Promise<boolean> {
  const noun = kind === "terminal" ? "terminal" : "browser tab";
  const key = `open:${session.id}:${kind}`;
  const open = () => (kind === "terminal" ? openTerminal(session.id, session.cwd) : openBrowserTab(session.id, session.cwd));
  return open().then(
    () => { dismissErrorKey(key); return true; },
    (error: unknown) => {
      showError(`Couldn't open a new ${noun}`, error, { key, actions: [{ label: "Try again", icon: "retry", run: () => openLocalTab(session, kind) }] });
      return false;
    },
  );
}

/**
 * A cloud session's tab actions: agents the runtime has, and terminals on
 * the VM. Adding either needs a live connection and manage access; the
 * menu says why when it is not there.
 */
/** Why the cloud "New tab" menu's items are disabled, or null when they are not. */
export function newTabBlockedReason(cloud: Pick<CloudSessionModel, "backend" | "connected" | "asleep" | "canWakeForTerminal" | "manage" | "machine" | "unavailable">): string | null {
  if (cloud.backend.readOnlyReason) return cloud.backend.readOnlyReason;
  if (cloud.machine) return cloud.connected && cloud.manage ? null : `Tabs and terminals open once ${cloud.machine.name} is connected.`;
  if (!cloud.connected) {
    // #1582: nothing is connecting to a workspace that needs attention or was deleted; say why instead.
    if (cloud.unavailable) return `The VM can't be reached, so no tabs or terminals can be opened. ${cloud.unavailable}`;
    if (!cloud.asleep) return "Connecting to the VM…";
    return cloud.canWakeForTerminal
      ? "Stopped: sending a message or choosing Terminal wakes the VM. Agent tabs are added once it runs."
      : "Stopped: sending a message wakes the VM. Terminals and new tabs need a VM admin.";
  }
  // A driver gets here too, so not "View only": tabs and terminals are a manager's.
  return cloud.manage ? null : "New tabs and terminals need a VM admin.";
}

/** The disabled menu's reason: a plain sentence, not the uppercase section header. */
export function NewTabHint({ children }: { children: ReactNode }) {
  return <DropdownMenuLabel className="max-w-64 whitespace-normal normal-case tracking-normal text-support font-normal text-muted-foreground" role="note">{children}</DropdownMenuLabel>;
}

function CloudTabActions({ session, selected, cloud, onShowPorts, newTabs, keysOnly }: { session: SessionEntry; selected: SelectedSessionTab | null; cloud: CloudSessionModel; onShowPorts?: () => void; newTabs: boolean; keysOnly: boolean }) {
  const { models, refresh, foreign } = usePickerModels(useModels(), true, cloud.asleep ? null : cloud.client);
  const picker = useRowMenu({ onOpenChange: (open) => open && void refresh() });
  const [error, setError] = useState<string | null>(null);
  // A cloud workspace session's tabs in the order of its strip (#1325); a machine session's, agents then terminals.
  // In the session view both are its chats: the terminals are the panel's dock's.
  const remote = useRemoteTabRow(session, cloud, (keysOnly || !cloud.machine) && !cloud.locked);
  const row = useMemo(() => (remote && keysOnly ? centerTabs(paneRow(remote, selected ? `${selected.kind}:${selected.id}` : null), false) : remote), [remote, keysOnly, selected?.kind, selected?.id]);
  const tabs = useMemo<SelectedSessionTab[]>(
    () =>
      row
        ? row.tabs.map((tab) => ({ kind: tab.kind, id: tab.id }))
        : [
            ...session.tabs.map((tab) => ({ kind: "agent" as const, id: tab.id })),
            ...cloud.terminals.map((terminal) => ({ kind: "terminal" as const, id: terminal.id })),
          ],
    [row, session.tabs, cloud.terminals],
  );
  const step = useCallback(
    (direction: 1 | -1) => {
      if (tabs.length < 2) return;
      const current = tabs.findIndex((tab) => tab.kind === selected?.kind && tab.id === selected.id);
      const next = current < 0 ? (direction === 1 ? 0 : tabs.length - 1) : (current + direction + tabs.length) % tabs.length;
      selectSessionTab(session.id, { kind: tabs[next].kind, id: tabs[next].id });
    },
    [selected, session.id, tabs],
  );
  const now = useRef(tabs);
  now.current = tabs;
  const openAt = useCallback((position: number) => {
    const tab = now.current[position - 1];
    if (tab) selectSessionTab(session.id, { kind: tab.kind, id: tab.id });
  }, [session.id]);
  const positions = useMemo(() => TAB_POSITION_SHORTCUTS.map((action, index) => ({ action, open: () => openAt(index + 1) })), [openAt]);
  const openLast = useCallback(() => openAt(now.current.length), [openAt]);
  const blocked = newTabBlockedReason(cloud);
  // A stopped workspace this attachment may manage: Terminal is the one item that wakes it, and only when chosen.
  // Not for a viewer or a driver (PRO-30): terminals are a manager's, so their wake would end in a refusal.
  const wakesForTerminal = cloud.canWakeForTerminal;
  const run = useCallback((label: string, action: () => Promise<unknown>) => {
    setError(null);
    void action().catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      showError(label, e);
    });
  }, []);
  // A remote session's terminals are in the panel's dock, which unfolds on the one just opened.
  const openRemoteTerminal = useCallback(async (options?: { wake: boolean }) => {
    await cloud.openTerminal(options);
    showPanelDock();
  }, [cloud]);
  const openDefaultNewTab = useCallback(() => {
    const currentPrefs = getPrefs();
    const resolved = resolveDefaultNewTab(
      currentPrefs.defaultNewTab,
      cloud.agents.map((agent) => ({ id: agent.id, available: true })),
      [],
    );
    if (resolved.kind === "terminal") {
      if (wakesForTerminal) {
        run("Couldn’t open a new terminal", () => openRemoteTerminal({ wake: true }));
        return;
      }
      if (!blocked) {
        run("Couldn’t open a new terminal", () => openRemoteTerminal());
        return;
      }
    } else if (resolved.kind === "agent" && !blocked && cloud.canAddTabs) {
      const match = cloud.agents.find((agent) => agent.id === resolved.harness);
      if (match) {
        run(`Couldn’t open a new ${match.name} tab`, () =>
          cloud.addAgentTab({ agent: match.id, ...cloudTabModel(models, foreign, match.id, currentPrefs), mode: currentPrefs.lastMode }),
        );
        return;
      }
    }
    picker.setOpen(true);
  }, [blocked, cloud, foreign, models, openRemoteTerminal, picker, run, wakesForTerminal]);
  useShortcut("session.newTab", openDefaultNewTab, { enabled: newTabs });
  useShortcut("session.nextTab", () => step(1));
  useShortcut("session.previousTab", () => step(-1));
  useShortcut("session.lastTab", openLast);
  // Close Tab closes the one on screen on the runtime, as its × in the strip does.
  const latestRow = useRef(row);
  latestRow.current = row;
  useShortcut("session.closeTab", () => {
    const current = latestRow.current;
    const shown = current?.tabs.find((tab) => tab.kind === selected?.kind && tab.id === selected.id);
    if (!current || !shown || cloud.closeBlockedReason) return;
    const label = peerLabel(shown, current.layout, cloudAgentLabel);
    void confirmCloseTab(shown, label).then((may) => {
      const latest = latestRow.current;
      if (may && latest?.tabs.some((tab) => tab.key === shown.key)) void closeRowTabTelling(latest, shown, selected, label);
    });
  }, { enabled: !!row });
  const focusBack = useFocusBack(picker.open);
  const prefs = getPrefs();
  const positionKeys = positions.map(({ action, open }) => <TabPositionShortcut key={action} action={action} open={open} />);
  if (!newTabs) return <>{positionKeys}</>;
  return (
    <DropdownMenu {...picker.root}>
      {positionKeys}
      {keysOnly ? <NewTabAnchor /> : <NewTabTrigger trigger={picker.trigger} />}
      <DropdownMenuContent align={keysOnly ? "center" : "end"} {...(keysOnly ? { onCloseAutoFocus: focusBack } : {})}>
        {(blocked || error) && <NewTabHint>{error ?? blocked}</NewTabHint>}
        <DropdownMenuLabel>New tab</DropdownMenuLabel>
        {cloud.agents.map((agent) => (
          <DropdownMenuItem
            key={agent.id}
            disabled={!!blocked || !cloud.canAddTabs}
            onSelect={() => run(`Couldn’t open a new ${agent.name} tab`, () => cloud.addAgentTab({ agent: agent.id, ...cloudTabModel(models, foreign, agent.id, prefs), mode: prefs.lastMode }))}
          >
            <AgentMark id={agent.id} decorative brand /><span>{agent.name}</span>
            {!blocked && !cloud.canAddTabs ? <span className="ml-auto pl-3 text-support text-faint">update the runtime</span> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {cloud.machine ? (
          <DropdownMenuItem disabled={!!blocked} onSelect={() => run("Couldn’t open a new terminal", () => openRemoteTerminal())}>
            <TerminalSquare /><span>Terminal</span><span className="ml-auto pl-3 text-support text-faint">on {cloud.machine.name}</span>
          </DropdownMenuItem>
        ) : (
          <>
            {wakesForTerminal ? (
              <DropdownMenuItem onSelect={() => run("Couldn’t open a new terminal", () => openRemoteTerminal({ wake: true }))} aria-label="Cloud terminal on the VM: wakes the VM">
                <TerminalSquare /><span>Cloud terminal</span><span className="ml-auto pl-3 text-body text-warning">wakes the VM</span>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled={!!blocked} onSelect={() => run("Couldn’t open a new terminal", () => openRemoteTerminal())}>
                <TerminalSquare /><span>Cloud terminal</span><span className="ml-auto pl-3 text-support text-faint">on the VM</span>
              </DropdownMenuItem>
            )}
            {cloud.openLocalTerminal && (
              <DropdownMenuItem disabled={!!blocked} onSelect={() => run("Couldn’t open a local terminal", () => cloud.openLocalTerminal!())}>
                <TerminalSquare /><span>Local terminal</span><span className="ml-auto pl-3 text-support text-faint">synced folder</span>
              </DropdownMenuItem>
            )}
          </>
        )}
        {/* Where a local session offers a browser page: a remote session says, once, what stays on this computer (MACHINES.md decision 7, #1325). */}
        <DropdownMenuSeparator />
        <NewTabHint>
          {cloud.machine ? <span data-testid="machine-local-only">{MACHINE_LOCAL_ONLY}</span> : <span data-testid="cloud-local-only">{REMOTE_LOCAL_ONLY}</span>}
        </NewTabHint>
        {onShowPorts && (
          <>
            <DropdownMenuSeparator />
            {/* Never wakes the workspace: the panel only says it is stopped. */}
            <DropdownMenuItem onSelect={onShowPorts}>
              <Globe /><span>Ports and previews</span><span className="ml-auto pl-3 text-support text-faint">right panel</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
