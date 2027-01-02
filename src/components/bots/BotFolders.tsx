import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useDndContext, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { Check, ChevronDown, EllipsisVertical, Folder, FolderPlus, Pencil, Pin, PinOff, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FoldBody } from "@/components/ui/Fold";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "@/components/layout/sidebarMenu";
import { errorMessage } from "@/lib/api";
import { botFolderKey, folderOf } from "@/lib/botFolders";
import { deleteBotFolder, makeBotFolder, moveBot, pinBot, renameBotFolder, useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { reportError } from "@/lib/errorToasts";
import { getPrefs, setPrefs } from "@/lib/prefs";
import type { Bot, BotFolder } from "@/types/bots";
import type { BotSidebarGroup } from "./botSidebarGroups";

/**
 * The folders of the sidebar's Bots section and the pins above them. A bot is moved by its row's menu, which the
 * keyboard and a screen reader reach like any other, or by dragging its row; both do the same.
 */

type Naming = { bot: Bot | null } | { folder: BotFolder };
const NameFolder = createContext<(naming: Naming) => void>(() => {});

const failed = reportError("Couldn't change where the bots are listed");

/** Pin and Move to folder, for a bot's menu. */
export function BotPlaceItems({ bot }: { bot: Bot }) {
  const { folders } = useBotStore();
  const name = useContext(NameFolder);
  const current = folderOf(bot, folders);
  const mark = (on: boolean) => (on ? <Check /> : <span aria-hidden className="size-4 shrink-0" />);
  return (
    <>
      <DropdownMenuItem onSelect={() => void pinBot(bot.id, !bot.pinned).catch(failed)} data-testid="bot-row-pin">
        {bot.pinned ? <PinOff /> : <Pin />} {bot.pinned ? "Unpin" : "Pin"}
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger data-testid="bot-row-move"><Folder /> Move to folder</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="w-52">
          {folders.map((folder) => (
            <DropdownMenuItem key={folder.id} role="menuitemradio" aria-checked={folder.id === current?.id} onSelect={() => void moveBot(bot.id, folder.id).catch(failed)}>
              {mark(folder.id === current?.id)} <span className="truncate" title={folder.name}>{folder.name}</span>
            </DropdownMenuItem>
          ))}
          {current && <DropdownMenuItem onSelect={() => void moveBot(bot.id, null).catch(failed)} data-testid="bot-row-move-out">{mark(false)} Out of {current.name}</DropdownMenuItem>}
          {folders.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => name({ bot })} data-testid="bot-row-new-folder"><FolderPlus /> New folder…</DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}

/** What a folded folder says for the bots in it: how many things need the person, and whether one failed or is at work. */
export function folderMarks(groups: readonly BotSidebarGroup[]) {
  let needs = 0;
  let failures = 0;
  let working = 0;
  for (const group of groups) {
    // As on a bot's own row: what waits in its sessions is among what it asks, where it asks anything.
    needs += group.asking > 0 ? group.asking : group.waiting;
    failures += group.failed + group.failedRuns.length;
    working += group.working;
  }
  return { needs, failures, working, unread: groups.some((group) => !!group.trouble) };
}

/** A folder: its header with its fold, its menu and, folded, what its bots would say; and the bots in it. */
export function BotFolderGroup({ folder, groups, open, children }: { folder: BotFolder; groups: readonly BotSidebarGroup[]; open: boolean; children: ReactNode }) {
  const name = useContext(NameFolder);
  const menu = useRowMenu();
  const drop = useDroppable({ id: `folder:${folder.id}`, data: { folder: folder.id } });
  const marks = folderMarks(groups);
  const toggle = () => setPrefs({ sidebarSections: { ...getPrefs().sidebarSections, [botFolderKey(folder.id)]: open ? "collapsed" : "expanded" } });
  const remove = async () => {
    const count = groups.length;
    if (count > 0 && !(await confirmInApp({
      title: `Delete the folder “${folder.name}”?`,
      body: `${count === 1 ? "The bot in it stays" : `The ${count} bots in it stay`} in the sidebar, in no folder.`,
      action: "Delete folder",
      destructive: true,
    }))) return;
    await deleteBotFolder(folder.id);
  };
  const said = open ? [] : [
    marks.unread && "what needs you could not be read for all of them",
    marks.needs > 0 && `${marks.needs} ${marks.needs === 1 ? "needs" : "need"} you`,
    marks.failures > 0 && `${marks.failures} failed`,
    marks.working > 0 && `${marks.working} at work`,
  ].filter(Boolean);
  return (
    <li ref={drop.setNodeRef} role="group" aria-label={folder.name} data-testid="bot-folder" data-folder={folder.id} className={cn("mb-1 rounded-lg last:mb-0", drop.isOver && "bg-info/10 ring-1 ring-inset ring-info/45")}>
      <div className={cn(actionRow, "relative flex h-8 min-w-0 items-center gap-1 rounded-lg pl-1 pr-1 transition-colors duration-150 hover:bg-surface-hover")} {...menu.surface}>
        <button
          type="button"
          data-row-trigger
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            toggle();
          }}
          aria-expanded={open}
          aria-label={`${folder.name}, folder, ${groups.length} ${groups.length === 1 ? "bot" : "bots"}${said.map((text) => `, ${text}`).join("")}`}
          data-testid="bot-folder-fold"
          className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
          <span aria-hidden className="flex size-5 shrink-0 items-center justify-center text-faint"><ChevronDown className={cn("size-3 transition-transform duration-150", !open && "-rotate-90")} /></span>
          <span aria-hidden className="flex size-5 shrink-0 items-center justify-center text-faint"><Folder className="size-4" /></span>
          <span className="ml-1 min-w-0 truncate text-body text-muted-foreground transition-colors group-hover/row:text-foreground" title={folder.name}>{folder.name}</span>
          <span aria-hidden className="ml-1 shrink-0 text-support tabular-nums text-faint">{groups.length > 0 ? groups.length : ""}</span>
        </button>
        {!open && (
          <span aria-hidden className={cn("flex shrink-0 items-center gap-1.5 pr-1", yieldsToRowActions)} title={said.join(", ") || undefined}>
            {marks.unread && <span className="text-body font-medium text-destructive">!</span>}
            {marks.needs > 0 && <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning/15 px-1.5 font-mono text-code font-medium tabular-nums text-warning" data-testid="bot-folder-needs-you">{marks.needs}</span>}
            {marks.failures > 0 && <span className="size-1.5 rounded-full bg-destructive" data-testid="bot-folder-failed" />}
            {marks.working > 0 && <ProcessingMark state="working" tone="info" decorative className="size-3" />}
          </span>
        )}
        <RowActions open={menu.open}>
          <DropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Menu for the folder ${folder.name}`} data-testid="bot-folder-menu"><EllipsisVertical /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-52">
              <DropdownMenuItem onSelect={() => name({ folder })} data-testid="bot-folder-rename"><Pencil /> Rename…</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => name({ bot: null })}><FolderPlus /> New folder…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onSelect={() => void remove().catch(failed)} data-testid="bot-folder-delete"><Trash2 /> Delete folder</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </RowActions>
      </div>
      <FoldBody open={open}>
        {groups.length > 0
          ? <ul aria-label={`Bots in ${folder.name}`} className="ml-3 flex flex-col gap-0.5">{children}</ul>
          : <p className="mx-2 my-1 rounded-md border border-dashed border-border/70 px-2 py-1.5 text-support text-faint">Drag a bot here</p>}
      </FoldBody>
    </li>
  );
}

const OUT = "folder:none";
const POINTER = { activationConstraint: { distance: 5 } };
/** The name that follows the pointer stands right of it, clear of what is under it. */
const BESIDE_POINTER: Modifier[] = [({ activatorEvent, draggingNodeRect, transform }) => {
  const at = activatorEvent && getEventCoordinates(activatorEvent);
  return at && draggingNodeRect ? { ...transform, x: transform.x + at.x - draggingNodeRect.left + 14 } : transform;
}];
/** The folder under the pointer, else the section around them all. */
const folderFirst: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const folder = hits.find((hit) => hit.id !== OUT);
  return folder ? [folder] : hits;
};

/** Where a bot let go of at this point goes: into the folder there, or with null out of its own; undefined beside the list. */
function dropAt(x: number, y: number): string | null | undefined {
  const under = document.elementsFromPoint(x, y);
  const list = under.map((element) => element.closest("[data-bot-list]")).find((element) => !!element);
  if (!list) return undefined;
  const folder = under.map((element) => element.closest<HTMLElement>("[data-folder]")).find((element) => !!element && list.contains(element));
  return folder?.dataset.folder ?? null;
}

/**
 * Bots are dragged by their rows into a folder, and out of one onto the rest of the section. The dialog that names a
 * folder is here too, so that a menu which closes does not take it along.
 */
export function BotFolderScope({ children }: { children: ReactNode }) {
  const [naming, setNaming] = useState<Naming | null>(null);
  const [dragged, setDragged] = useState<Bot | null>(null);
  const { bots, folders } = useBotStore();
  const sensors = useSensors(useSensor(PointerSensor, POINTER));
  // Read from the page as the pointer is let go: `over` is what the last redraw found, and on a busy computer the
  // pointer has moved on since, so the bot would stay where it was or land in a folder it had left.
  const released = useRef<string | null | undefined>(undefined);
  const stopWatching = useRef(() => {});
  const watchRelease = () => {
    stopWatching.current();
    released.current = undefined;
    const note = (event: PointerEvent) => { released.current = dropAt(event.clientX, event.clientY); };
    window.addEventListener("pointerup", note, true);
    stopWatching.current = () => window.removeEventListener("pointerup", note, true);
  };
  useEffect(() => () => stopWatching.current(), []);
  const nameOf = (id: unknown) => folders.find((folder) => folder.id === id)?.name;
  const accessibility = {
    screenReaderInstructions: { draggable: "" },
    announcements: {
      onDragStart: ({ active }: { active: { id: string | number } }) => `Picked up ${bots.find((bot) => bot.id === active.id)?.name ?? "a bot"}.`,
      onDragOver: ({ over }: { over: { data: { current?: Record<string, unknown> } } | null }) => (nameOf(over?.data.current?.folder) ? `Over the folder ${nameOf(over?.data.current?.folder)}.` : undefined),
      onDragEnd: () => (nameOf(released.current) ? `Dropped in the folder ${nameOf(released.current)}.` : "Dropped."),
      onDragCancel: () => "Move cancelled.",
    },
  };
  return (
    <NameFolder.Provider value={setNaming}>
      <DndContext
        sensors={sensors}
        collisionDetection={folderFirst}
        accessibility={accessibility}
        onDragStart={({ active }) => {
          watchRelease();
          setDragged(bots.find((bot) => bot.id === active.id) ?? null);
        }}
        onDragCancel={() => {
          stopWatching.current();
          setDragged(null);
        }}
        onDragEnd={({ active }) => {
          stopWatching.current();
          setDragged(null);
          const bot = bots.find((value) => value.id === active.id);
          const to = released.current;
          if (!bot || to === undefined) return;
          // A pinned bot dropped outside the folders is where it was.
          if (to === (folderOf(bot, folders)?.id ?? null) && !(to && bot.pinned)) return;
          if (to === null && bot.pinned) return;
          void moveBot(bot.id, to).catch(failed);
        }}
      >
        {children}
        {typeof document !== "undefined" && createPortal(
          <DragOverlay dropAnimation={null} modifiers={BESIDE_POINTER}>
            {dragged && <div className="pointer-events-none flex h-8 w-fit max-w-56 items-center rounded-lg bg-popover px-3 text-body text-foreground tx-elevated"><span className="truncate">{dragged.name}</span></div>}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
      {naming && <FolderNameDialog key={"folder" in naming ? naming.folder.id : "new"} naming={naming} onClose={() => setNaming(null)} />}
    </NameFolder.Provider>
  );
}

/** The section's list, which takes a bot out of its folder when it is dropped here, and says so while one is held. */
export function BotList({ children }: { children: ReactNode }) {
  const { active } = useDndContext();
  const { bots, folders } = useBotStore();
  const drop = useDroppable({ id: OUT, data: { folder: null } });
  const held = active && bots.find((bot) => bot.id === active.id);
  const from = held && !held.pinned ? folderOf(held, folders) : null;
  return (
    <ul ref={drop.setNodeRef} className="flex flex-col gap-0.5" aria-label="Bots" data-bot-list>
      {children}
      {from && <li className={cn("mx-2 my-1 rounded-md border border-dashed px-2 py-1.5 text-support", drop.isOver ? "border-info/60 text-foreground" : "border-border/70 text-faint")} data-testid="bot-folder-out">Drop here to take it out of {from.name}</li>}
    </ul>
  );
}

/** Makes a bot's row one that can be dragged with the pointer; its menu does the same for the keyboard. */
export function useBotDrag(bot: Bot) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: bot.id });
  return useMemo(() => ({ ref: setNodeRef, onPointerDown: listeners?.onPointerDown as React.PointerEventHandler | undefined, isDragging }), [setNodeRef, listeners, isDragging]);
}

function FolderNameDialog({ naming, onClose }: { naming: Naming; onClose: () => void }) {
  const folder = "folder" in naming ? naming.folder : null;
  const bot = "bot" in naming ? naming.bot : null;
  const [name, setName] = useState(folder?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    setBusy(true);
    setError(null);
    (folder ? renameBotFolder(folder.id, name) : makeBotFolder(name, bot?.id)).then(onClose, (cause) => {
      setError(errorMessage(cause));
      setBusy(false);
    });
  };
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent width="max-w-[26rem]" data-testid="bot-folder-dialog">
        <DialogHeader>
          <DialogTitle>{folder ? "Rename folder" : "New folder"}</DialogTitle>
          <DialogDescription>{folder ? "The bots in it stay as they are." : bot ? `${bot.name} is put in it.` : "Keeps bots together in the sidebar."}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); if (!busy && name.trim()) save(); }}>
          <label className="block text-body font-medium">Name<TextField autoFocus aria-label="Folder name" value={name} maxLength={60} disabled={busy} onFocus={(event) => event.target.select()} onChange={(event) => setName(event.target.value)} className="mt-2 font-normal" /></label>
          {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" busy={busy} disabled={!name.trim()}>{folder ? "Rename" : "Make folder"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
