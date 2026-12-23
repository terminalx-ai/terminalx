import { useState, type ReactNode } from "react";
import { Archive, ArrowUpDown, Check, ChevronDown, ChevronRight, Crown, EllipsisVertical, Folder, FolderInput, FolderMinus, FolderPlus, FoldVertical, Layers, PanelLeftDashed, Pause, Plus, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, MenuItemText } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { RowActions, actionRow } from "./RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "./sidebarMenu";
import { useFold } from "./useFold";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { holdMenuFocus, keepFocusForNameField } from "@/lib/cloudSidebarSections";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { dismissAgentSidebarEdit, editLocalSection, openSectionDialog, runSectionEdit, undoAgentSidebarEdit, useLocalSections, type LocalSection } from "@/lib/localSections";
import { archiveSessions, conversationTitle, startSessionInSection, useSessionStore } from "@/lib/sessions";
import { customSessionOrder, useSidebarOrder } from "@/lib/sidebarOrder";
import { SortableStatusGroups, SidebarDragScope, SidebarSection, SidebarSectionOrder, SidebarSortList, useInSidebarDragScope, useSidebarSectionDrag } from "./SidebarSort";
import type { SessionEntry } from "@/types/session";

function openDialog(dialog: Parameters<typeof openSectionDialog>[0]) { holdMenuFocus(); openSectionDialog(dialog); }

function isRunningSession(session: SessionEntry): boolean {
  return session.tabs.some((tab) => tab.status === "in_progress");
}

function isActiveSession(session: SessionEntry): boolean {
  return session.tabs.some((tab) => tab.status === "in_progress" || tab.status === "waiting");
}

function isFinishedSession(session: SessionEntry): boolean {
  if (session.archived || isActiveSession(session)) return false;
  if (session.manualStatus === "done") return true;
  if (session.manualStatus === "canceled") return false;
  return session.tabs.length > 0 && session.tabs.every((tab) => tab.status === "completed");
}

/**
 * A section's sessions as it draws them. A compact workstream keeps its managers and active sessions on screen and
 * folds the rest below them; every other section draws them all, in the order given.
 */
export function sectionRows(section: LocalSection, sessions: readonly SessionEntry[], { portfolioOn, filtered, groupByStatus = false }: { portfolioOn: boolean; filtered: boolean; groupByStatus?: boolean }): { shown: readonly SessionEntry[]; folded: readonly SessionEntry[] } {
  const workstream = portfolioOn ? section.workstream : null;
  if (!workstream?.compactSidebar || filtered || groupByStatus) return { shown: sessions, folded: [] };
  const stays = (session: SessionEntry) => workstream.managerSessionIds.includes(session.id) || isActiveSession(session);
  return { shown: sessions.filter(stays), folded: sessions.filter((session) => !stays(session)) };
}

/**
 * Same menu for single sessions and rows representing several sessions on a branch (02.19): a heading, each section
 * with its mark and how many sessions it holds, a check on the one they are in, New section…, and, while they are in
 * one, Remove from section, which says where they go back to (`home`, their project).
 */
export function MoveToLocalSectionItems({ sessionIds, home, contextMenu = false }: { sessionIds: string[]; home?: string | null; contextMenu?: boolean }) {
  const { sections } = useLocalSections();
  const known = useSessionStore().sessions;
  const Sub = contextMenu ? ContextMenuSub : DropdownMenuSub;
  const Trigger = contextMenu ? ContextMenuSubTrigger : DropdownMenuSubTrigger;
  const Content = contextMenu ? ContextMenuSubContent : DropdownMenuSubContent;
  const Item = contextMenu ? ContextMenuItem : DropdownMenuItem;
  const Separator = contextMenu ? ContextMenuSeparator : DropdownMenuSeparator;
  const Label = contextMenu ? ContextMenuLabel : DropdownMenuLabel;
  const inSome = sections.some((section) => section.sessions.some((id) => sessionIds.includes(id)));
  // Only sessions that are still here count: a section keeps the ids of ones deleted since.
  const live = new Set(known.filter((session) => !session.archived).map((session) => session.id));
  return <Sub>
    <Trigger><FolderInput /> Move to section</Trigger>
    <Content className="max-h-80 w-[236px] overflow-y-auto">
      {sections.length > 0 && <Label className="px-2 pt-1.5 pb-1 font-normal tracking-[.08em]">Move to section</Label>}
      {sections.map((section) => {
        const current = sessionIds.every((id) => section.sessions.includes(id));
        return <Item key={section.id} role="menuitemradio" aria-checked={current} onSelect={() => { if (!current) runSectionEdit({ kind: "move", sessionIds, sectionId: section.id }); }}>
          {section.emoji ? <span aria-hidden className="grid size-4 shrink-0 place-items-center text-xs leading-none">{section.emoji}</span> : <Folder />}
          <span className="min-w-0 flex-1 truncate">{section.name}</span>
          <span aria-hidden className="font-mono text-xs text-faint tabular-nums">{section.sessions.filter((id) => live.has(id)).length}</span>
          <span className="grid w-4 shrink-0 place-items-center">{current && <Check className="text-foreground!" />}</span>
        </Item>;
      })}
      {sections.length > 0 && <Separator />}
      <Item onSelect={() => openDialog({ kind: "create", sessionIds })}><FolderPlus /> New section…</Item>
      {inSome && <Item className="items-start" onSelect={() => runSectionEdit({ kind: "move", sessionIds, sectionId: null })}>
        <FolderMinus className="mt-0.5" /> <MenuItemText label="Remove from section" hint={home ? `Back under ${home}` : "Back to the main list"} />
      </Item>}
    </Content>
  </Sub>;
}

/**
 * A group's header in the session list (02.14): its icon, name and count, then its actions on hover and its fold
 * at the end. A section, the Pinned group.
 */
export function GroupHeader({ icon, prefix, name, count, badge, open, onToggle, handle, actions, surface, headerRef, className }: {
  icon: ReactNode; prefix?: ReactNode; name: string; count: number; badge?: ReactNode; open: boolean; onToggle: () => void; actions?: ReactNode;
  /** A keyboard grip that drags the group: always reachable, drawn on hover or focus by itself. */
  handle?: ReactNode;
  surface?: Record<string, unknown>; headerRef?: (node: HTMLElement | null) => void; className?: string;
}) {
  return (
    <div ref={headerRef} className={cn(actionRow, "relative mt-2 flex h-8 min-w-0 items-center gap-0.5 rounded-lg pr-1 transition-colors duration-150 hover:bg-surface-hover", className)} {...surface}>
      <button type="button" data-row-trigger aria-expanded={open} aria-label={`${name} ${count}`} onClick={onToggle} className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 text-left text-muted-foreground outline-none">
        {prefix}
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
        <span className="min-w-0 truncate text-sm font-normal text-muted-foreground transition-colors group-hover/row:text-foreground">{name}</span>
        {badge ?? <span className="shrink-0 font-mono text-xs tabular-nums text-faint">{count}</span>}
      </button>
      {handle}
      {actions && <RowActions trailingInset="chevron">{actions}</RowActions>}
      <button type="button" aria-hidden tabIndex={-1} onClick={onToggle} className={cn("flex size-5 shrink-0 items-center justify-center rounded-sm text-faint outline-none hover:text-muted-foreground", open && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100")}>
        <ChevronDown className={cn("size-3.5 transition-transform", !open && "-rotate-90")} />
      </button>
    </div>
  );
}

export function LocalSidebarSections({ groups, filtered, statusFiltered = false, groupByStatus = false, renderSession }: {
  groups: { section: LocalSection; items: SessionEntry[] }[];
  filtered: boolean;
  /** A status filter (not only a project scope) is on: folded status groups open to show its matches. */
  statusFiltered?: boolean;
  groupByStatus?: boolean;
  renderSession: (session: SessionEntry) => ReactNode;
}) {
  const { error, lastAgentEdit } = useLocalSections();
  const portfolioOn = useExperimentalSettings()?.portfolio === true;
  const order = useSidebarOrder();
  const scoped = useInSidebarDragScope();
  const content = <>
    <SidebarSectionOrder ids={groups.map(({ section }) => section.id)}>
      {groups.map(({ section, items }, index) => (!filtered || items.length > 0) && <Section key={section.id} section={section} sessions={order.custom ? customSessionOrder(items, order) : items} index={index} count={groups.length} filtered={filtered} statusFiltered={statusFiltered} groupByStatus={groupByStatus} portfolioOn={portfolioOn} renderSession={renderSession} />)}
    </SidebarSectionOrder>
    {/* No standing "New section…" row: a section is made from a chat's menu, Move to section → New section…, where there is a chat to put in it. */}
    {portfolioOn && lastAgentEdit && (
      <div
        role="status"
        data-testid="agent-sidebar-edit-toast"
        title={lastAgentEdit.summary}
        className="mx-1 mt-1.5 mb-1 flex items-center gap-2 rounded-lg border border-border bg-surface-raised px-2.5 py-1.5 text-xs text-foreground shadow-sm"
      >
        <PanelLeftDashed className="size-3.5 shrink-0 text-violet-400" />
        <span className="min-w-0 flex-1 truncate">
          Sidebar updated by <strong className="font-semibold">{lastAgentEdit.actorLabel}</strong>
        </span>
        <button
          type="button"
          onClick={() => { void undoAgentSidebarEdit(lastAgentEdit.editId).catch(() => {}); }}
          className="shrink-0 rounded-md bg-surface-hover px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-selected"
        >
          Undo
        </button>
        <button
          type="button"
          aria-label="Dismiss sidebar edit notice"
          onClick={dismissAgentSidebarEdit}
          className="shrink-0 rounded-sm p-0.5 text-faint hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      </div>
    )}
    {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
  </>;
  // Inside the sidebar's own drag scope the main list is a drop target too. Alone (the simple layout), sessions move
  // between sections, leave them by a target after the last one, and come in from the project tree by SidebarSort's bridge.
  return scoped ? content : <SidebarDragScope main={false} mainTarget>{content}</SidebarDragScope>;
}

function PriorityDialog({ section, onClose }: { section: LocalSection; onClose: () => void }) {
  const [priorityText, setPriorityText] = useState(section.workstream?.priority != null ? String(section.workstream.priority) : "");
  const [basis, setBasis] = useState(section.workstream?.priorityBasis ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const trimmed = priorityText.trim();
    let parsed: number | null = null;
    if (trimmed) {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1) {
        setError("Priority must be a positive whole number (1, 2, 3…).");
        return;
      }
      parsed = n;
    }
    setBusy(true);
    setError(null);
    try {
      await editLocalSection({ kind: "setPriority", id: section.id, priority: parsed, basis: basis.trim() || null });
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const inputClass = "mt-1 w-full rounded-md border border-border bg-well px-2.5 py-1.5 text-sm outline-none focus:border-ring";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent width="max-w-[24rem]" onEscapeKeyDown={(event) => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="text-base font-semibold">Set standing priority</DialogTitle>
          <DialogDescription>Rank “{section.name}” relative to other workstreams (1 is highest; leave empty to clear).</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="block text-sm">
            Priority rank
            <input
              autoFocus
              type="number"
              min={1}
              max={99}
              value={priorityText}
              disabled={busy}
              onChange={(event) => setPriorityText(event.target.value)}
              placeholder="1"
              className={inputClass}
            />
          </label>
          <label className="mt-3 block text-sm">
            Rationale (optional)
            <input
              value={basis}
              maxLength={500}
              disabled={busy}
              onChange={(event) => setBasis(event.target.value)}
              placeholder="Why this priority now?"
              className={inputClass}
            />
          </label>
          {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Section({ section, sessions, index, count, filtered, statusFiltered, groupByStatus, portfolioOn, renderSession }: {
  section: LocalSection; sessions: SessionEntry[]; index: number; count: number; filtered: boolean; statusFiltered: boolean; groupByStatus: boolean; portfolioOn: boolean; renderSession: (session: SessionEntry) => ReactNode;
}) {
  const [expanded, toggle] = useFold(`local-section:${section.id}`, true);
  const [showFoldedWorkers, setShowFoldedWorkers] = useState(false);
  const [priorityDialogOpen, setPriorityDialogOpen] = useState(false);
  const menu = useRowMenu();
  const open = expanded || filtered;
  const drag = useSidebarSectionDrag(section, count > 1);
  const workstream = portfolioOn ? (section.workstream ?? null) : null;

  const runningCount = workstream ? sessions.filter(isRunningSession).length : 0;
  const managerIds = workstream ? new Set(workstream.managerSessionIds) : null;
  const finishedSessions = workstream
    ? sessions.filter((s) => !managerIds?.has(s.id) && isFinishedSession(s))
    : [];

  // The section's emoji is its icon; one with none has a line icon in the accent colour (02.14).
  const icon = section.emoji
    ? <span className="max-w-6 truncate text-xs leading-none">{section.emoji}</span>
    : workstream
      ? workstream.state === "paused"
        ? <Pause className="size-3 text-faint" />
        : <span className={cn("size-2 rounded-full", runningCount > 0 || workstream.state === "active" ? "bg-emerald-500" : workstream.state === "completed" ? "bg-sky-400" : "bg-muted-foreground/50")} />
      : <Layers className="size-3.5 text-accent" />;

  const priorityPrefix = workstream?.priority != null ? (
    <span data-workstream-priority className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-faint">
      P{workstream.priority}
    </span>
  ) : undefined;

  const workstreamBadge = workstream ? (
    runningCount > 0 ? (
      <span data-workstream-running className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-emerald-500">
        {runningCount} run
      </span>
    ) : workstream.state === "paused" ? (
      <span data-workstream-state className="ml-auto shrink-0 text-2xs text-faint">paused</span>
    ) : workstream.state === "completed" ? (
      <span data-workstream-state className="ml-auto shrink-0 text-2xs text-faint">done</span>
    ) : workstream.state === "queued" ? (
      <span data-workstream-state className="ml-auto shrink-0 text-2xs text-faint">queued</span>
    ) : undefined
  ) : undefined;

  const renderRow = (session: SessionEntry) => {
    const row = renderSession(session);
    if (!managerIds?.has(session.id)) return row;
    return (
      <div key={session.id} className="relative" data-workstream-manager={session.id}>
        {row}
        <span
          aria-label="Manager thread"
          title="Manager thread"
          data-workstream-manager-crown={session.id}
          className="pointer-events-none absolute top-1/2 left-1 z-10 -translate-y-1/2 text-amber-400"
        >
          <Crown className="size-3" />
        </span>
      </div>
    );
  };

  const { shown: visibleSessions, folded: foldedSessions } = sectionRows(section, sessions, { portfolioOn, filtered, groupByStatus });
  const foldedDoneCount = foldedSessions.filter(isFinishedSession).length;
  const foldedIdleCount = foldedSessions.length - foldedDoneCount;
  const foldedSummary = [
    foldedIdleCount > 0 ? `${foldedIdleCount} idle` : null,
    foldedDoneCount > 0 ? `${foldedDoneCount} done` : null,
  ].filter(Boolean).join(" · ");

  return <section ref={drag.ref} style={drag.style} aria-label={`${section.name} section`} className={cn("mb-2 rounded-md", drag.over && "bg-info/10 ring-1 ring-inset ring-info/45")} data-local-section={section.id} data-drop-over={drag.over || undefined}>
    <DropdownMenu {...menu.root}>
      <GroupHeader
        headerRef={drag.headerRef}
        surface={menu.surface}
        prefix={priorityPrefix}
        icon={icon}
        name={section.name}
        count={sessions.length}
        badge={workstreamBadge}
        open={open}
        onToggle={toggle}
        handle={drag.handle}
        actions={<>
          <Button variant="ghost" size="icon-xs" aria-label={`New session in ${section.name}`} onClick={() => startSessionInSection(section.id)}><Plus /></Button>
          <DropdownMenuTrigger asChild {...menu.trigger}><Button variant="ghost" size="icon-xs" aria-label={`Menu for section ${section.name}`}><EllipsisVertical /></Button></DropdownMenuTrigger>
        </>}
      />
      <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} onCloseAutoFocus={keepFocusForNameField}>
        {workstream && <>
          <DropdownMenuLabel className="px-2 pt-1 pb-1 font-normal tracking-wider uppercase text-faint">
            {section.name}{workstream.priority != null ? ` · P${workstream.priority}` : ""}
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => {
            window.dispatchEvent(new CustomEvent("terminalx:open-portfolio-workstream", { detail: { sectionId: section.id } }));
          }}>
            <Layers className="text-primary" /> Open in Portfolio
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { holdMenuFocus(); setPriorityDialogOpen(true); }}>
            <ArrowUpDown /> Set standing priority…
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger><Crown className="text-amber-400" /> Designate manager thread</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-72 w-[236px] overflow-y-auto">
              {sessions.length === 0 ? (
                <DropdownMenuItem disabled>No sessions in section</DropdownMenuItem>
              ) : sessions.map((session) => {
                const isMgr = managerIds?.has(session.id) ?? false;
                return (
                  <DropdownMenuItem
                    key={session.id}
                    role="menuitemcheckbox"
                    aria-checked={isMgr}
                    onSelect={() => {
                      runSectionEdit(
                        isMgr
                          ? { kind: "removeManager", id: section.id, sessionId: session.id }
                          : { kind: "addManager", id: section.id, sessionId: session.id },
                      );
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{conversationTitle(session)}</span>
                    <span className="grid w-4 shrink-0 place-items-center">{isMgr && <Check className="text-foreground!" />}</span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={workstream.compactSidebar}
            onSelect={() => runSectionEdit({ kind: "setCompact", id: section.id, compactSidebar: !workstream.compactSidebar })}
          >
            <FoldVertical />
            <span className="min-w-0 flex-1">Compact worker rows</span>
            {workstream.compactSidebar && <Check className="ml-auto text-emerald-500" />}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={finishedSessions.length === 0}
            onSelect={() => { void archiveSessions(finishedSessions.map((s) => s.id), true); }}
          >
            <Archive />
            {finishedSessions.length > 0 ? `Archive ${finishedSessions.length} finished threads` : "Archive finished threads"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>}
        <DropdownMenuItem onSelect={() => { holdMenuFocus(); startSessionInSection(section.id); }}>New session in section</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openDialog({ kind: "rename", section })}>Rename section…</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openDialog({ kind: "emoji", section })}>Change emoji…</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={index === 0} onSelect={() => runSectionEdit({ kind: "reorder", id: section.id, by: -1 })}>Move section up</DropdownMenuItem>
        <DropdownMenuItem disabled={index === count - 1} onSelect={() => runSectionEdit({ kind: "reorder", id: section.id, by: 1 })}>Move section down</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={() => openDialog({ kind: "delete", section })}>Delete section…</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {priorityDialogOpen && <PriorityDialog section={section} onClose={() => setPriorityDialogOpen(false)} />}
    {open && <SidebarSection id={section.id} name={section.name}>{sessions.length ? <>
      <ul className="flex flex-col [--indent:10px]">
        {groupByStatus
          ? <SortableStatusGroups sessions={sessions} scope={`local-section:${section.id}`} onAdd={() => startSessionInSection(section.id)} filtered={statusFiltered}>{renderRow}</SortableStatusGroups>
          : <SidebarSortList items={visibleSessions.map((session) => ({ id: session.id, name: conversationTitle(session) }))}>{visibleSessions.map(renderRow)}</SidebarSortList>}
      </ul>
      {foldedSessions.length > 0 && (
        <div className="mt-0.5 pl-1">
          <button
            type="button"
            data-workstream-compact-toggle={section.id}
            aria-expanded={showFoldedWorkers}
            onClick={() => setShowFoldedWorkers((prev) => !prev)}
            className="flex h-6 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-faint transition-colors hover:bg-surface-hover hover:text-muted-foreground"
          >
            <ChevronRight className={cn("size-3 shrink-0 transition-transform", showFoldedWorkers && "rotate-90")} />
            <span className="truncate">{foldedSummary}</span>
          </button>
          {showFoldedWorkers && (
            <ul className="flex flex-col [--indent:10px]">
              <SidebarSortList items={foldedSessions.map((session) => ({ id: session.id, name: conversationTitle(session) }))}>
                {foldedSessions.map(renderRow)}
              </SidebarSortList>
            </ul>
          )}
        </div>
      )}
    </> : <p className={cn("mx-2 grid h-8 place-items-center rounded-md border border-dashed border-border text-xs text-faint", drag.over && "border-info/60 text-foreground")}>Drag sessions here</p>}</SidebarSection>}
  </section>;
}
