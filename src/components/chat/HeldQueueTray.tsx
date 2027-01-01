import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, ChevronDown, ChevronUp, FileText, GripVertical, Image, Pause, Pencil, Play, Send, Trash2, Undo2 } from "@/icons";
import { Button } from "@/components/ui/button";
import type { HeldFollowUp, HeldQueue } from "@/types/events";
import type { HeldQueueChange } from "@/lib/heldQueue";
import { limitWaitText } from "@terminalx/portable/heldQueue";
import { usePromptTextProps } from "@/lib/autocorrect";
import { ariaKeyShortcut, bindingText, chordOf } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { returnToDraft } from "@/lib/composerSends";

const ORDINALS = ["1st", "2nd", "3rd"];
export const ordinal = (n: number) => ORDINALS[n - 1] ?? `${n}th`;

/** A held message named in a toast: its words, cut short, or what is attached. */
function quoted(item: HeldFollowUp | undefined): string {
  const text = item?.text.trim().split("\n")[0] ?? "";
  const name = text || (item?.images.length ? "Image attachment" : "Attached files");
  return `“${name.length > 60 ? `${name.slice(0, 59)}…` : name}”`;
}

/**
 * What a failed change says (PRO-380, design 03.21): which action failed as
 * the title, and what state the queue is in now as the body. The agent's own
 * line follows it.
 */
function failure(change: HeldQueueChange, queue: HeldQueue): { title: string; state: string } {
  const index = "id" in change ? queue.items.findIndex(item => item.id === change.id) : -1;
  const item = queue.items[index];
  switch (change.type) {
    case "move": return { title: "Couldn't reorder held messages", state: `${quoted(item)} went back to ${ordinal(index + 1)}` };
    case "pause": return change.paused
      ? { title: "Couldn't pause the held messages", state: "They still go out one after each turn" }
      : { title: "Couldn't resume the held messages", state: "They're still paused and in the same order" };
    case "edit": return { title: "Couldn't save the held message", state: `${quoted(item)} still reads as it did` };
    case "delete": return { title: "Couldn't delete the held message", state: `${quoted(item)} is still held` };
    case "sendNow": return { title: "Couldn't send the held message now", state: `${quoted(item)} is still held in its place` };
    case "enqueue": return { title: "Couldn't hold the message", state: "It was not added to the queue" };
  }
}

/**
 * A failed change as it is tried again on `queue` as it is now: a move goes to
 * the same position (`target`), and one about a message that is no longer
 * held cannot be tried at all.
 */
export function againNow(action: HeldQueueChange, target: number, queue: HeldQueue): HeldQueueChange {
  if (!("id" in action)) return action;
  if (!queue.items.some(item => item.id === action.id)) throw new Error("That message is no longer held.");
  if (action.type !== "move") return action;
  const others = queue.items.filter(item => item.id !== action.id);
  return { ...action, beforeId: others[target]?.id ?? null };
}

/**
 * The follow-ups held until the agent's turn ends (PRO-380, design 03.12):
 * one card above the composer, a one-line row each. Editing one keeps the
 * queue running; a change that fails is said in a toast with Try again.
 */
export function HeldQueueTray({ queue, onChange, disabled, busy, scope = "held", unavailable, row, limitSaid = false, onEditingChange, onOpenTerminal }: {
  queue: HeldQueue;
  onChange(change: HeldQueueChange): Promise<void>;
  disabled?: boolean;
  busy: boolean;
  /** Keeps one tab's failure toasts apart from another's: the tab's id. */
  scope?: string;
  /**
   * What this queue cannot do, and why (#1328: a cloud or machine runtime
   * holds its follow-ups in the order they were sent, and never pauses
   * them). Those controls are shown disabled with the reason.
   */
  unavailable?: { move?: string; pause?: string };
  /** Who sent a held message, and why this person may not change it, where that applies (a shared workspace). */
  row?: (id: string) => { author?: string | null; locked?: string | null; editLocked?: string | null } | undefined;
  /** The limit's card stands above the tray and says when it resets. */
  limitSaid?: boolean;
  /** Notifies the composer which 1-based held message is currently being edited, or null (PRO-208). */
  onEditingChange?: (index: number | null) => void;
  /** Opens the agent's terminal when the queue error asks the user to answer/clear it there. */
  onOpenTerminal?: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState<{ id: string; text: string; original: string } | null>(null);
  const [pending, setPending] = useState(false);
  /** The row whose move failed and went back to where it was. */
  const [movedBack, setMovedBack] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  /** The row last edited: its Edit button takes focus back once the editor closes (the row is drawn anew). */
  const lastEdited = useRef<string | null>(null);
  const section = useRef<HTMLElement | null>(null);
  const editor = useRef<HTMLTextAreaElement | null>(null);
  const changing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // In the commit that adds or removes the editor: an effect can run a task
  // later (when the edit closes after an await), leaving focus on <body>.
  useLayoutEffect(() => {
    if (editing) editor.current?.focus();
    else if (lastEdited.current) section.current?.querySelector<HTMLButtonElement>(`[data-edit-held="${CSS.escape(lastEdited.current)}"]`)?.focus();
  }, [editing?.id]);
  // The queue keeps running while a message is edited: one that went out first cannot be changed any more.
  const editedIndex = editing ? queue.items.findIndex(item => item.id === editing.id) : -1;
  const editedGone = !!editing && editedIndex < 0;
  useEffect(() => {
    onEditingChange?.(editedIndex >= 0 ? editedIndex + 1 : null);
  }, [editedIndex, onEditingChange]);
  useEffect(() => {
    if (!editedGone) return;
    // What was written is kept: in the message box, to be sent as a message of its own or thrown away.
    const written = !!editing?.text.trim() && editing.text !== editing.original;
    if (written) returnToDraft(scope, editing.text);
    showError(written
      ? "It went to the agent as it was, before the edit was saved. Your edit is in the message box"
      : "It went to the agent before the edit was saved, as it was", undefined, { title: "Couldn't save the held message", key: `${scope}:edit`, copy: false });
    setEditing(null);
  }, [editedGone]);
  const textProps = usePromptTextProps();
  const locked = disabled || pending || !!queue.sending;
  // A toast's Try again runs after this render: it reads the queue and what blocks a change as they are then.
  // A change under way is `changing`, set and cleared at once; `pending` follows it a render later.
  const latest = useRef({ queue, blocked: disabled || !!queue.sending });
  latest.current = { queue, blocked: disabled || !!queue.sending };
  /** `retry`: from a toast's Try again, which says why it cannot run rather than doing nothing. */
  const change = async (action: HeldQueueChange, retry = false): Promise<boolean> => {
    if (latest.current.blocked || changing.current) {
      if (retry) throw new Error("The held messages are changing. Try again in a moment.");
      return false;
    }
    const queue = latest.current.queue;
    changing.current = true;
    setPending(true);
    setAnnouncement("");
    const said = failure(action, queue);
    const key = `${scope}:${action.type === "pause" ? (action.paused ? "pause" : "resume") : action.type}`;
    try {
      await onChange(action);
      dismissErrorKey(key);
      // The row that went back stays marked until a move works.
      if (action.type === "move") setMovedBack(null);
      if (action.type === "delete") setAnnouncement("Deleted held follow-up.");
      if (action.type === "move") {
        const others = queue.items.filter(item => item.id !== action.id);
        const position = action.beforeId ? others.findIndex(item => item.id === action.beforeId) + 1 : queue.items.length;
        setAnnouncement(`Moved held follow-up to position ${position}.`);
      }
      return true;
    } catch (cause) {
      if (action.type === "move") setMovedBack(action.id);
      // A move is tried again to the same place in the queue as it is by then, not before a row that moved since.
      const others = queue.items.filter(item => item.id !== ("id" in action ? action.id : null));
      const target = action.type === "move" ? (action.beforeId ? others.findIndex(item => item.id === action.beforeId) : others.length) : -1;
      showError(said.state, cause, {
        title: said.title,
        key,
        actions: [{
          label: "Try again",
          icon: "retry",
          run: async () => {
            const again = againNow(action, target, latest.current.queue);
            // The tray has gone (its tab closed): nothing else here changes the queue.
            if (!mounted.current) return onChange(again);
            return change(again, true);
          },
        }],
      });
      return false;
    } finally {
      changing.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const finishEdit = async (save: boolean, sendNow = false) => {
    if (!editing || locked || changing.current) return;
    const item = queue.items.find(item => item.id === editing.id);
    if (save && (!item || (!editing.text.trim() && !item.images.length && !item.files?.length))) return;
    if (save && editing.text !== item!.text && !await change({ type: "edit", id: editing.id, text: editing.text })) return;
    setEditing(null);
    if (sendNow) await change({ type: "sendNow", id: editing.id });
  };
  const moveOff = unavailable?.move ?? null;
  const pauseOff = unavailable?.pause ?? null;
  const move = (id: string, beforeId: string | null) => { if (!moveOff) void change({ type: "move", id, beforeId }); };
  const count = queue.items.length;
  // At the plan's limit: with a time the queue goes out by itself then; without one it is paused until somebody tries.
  const limitWait = limitWaitText(queue, undefined, undefined, limitSaid);
  const goesAtReset = limitWait !== null && !queue.paused && queue.waitsForLimit?.until !== undefined;
  const limitPaused = limitWait !== null && queue.paused && queue.waitsForLimit?.until === undefined;
  const headerButton = "flex h-6 items-center gap-1 whitespace-nowrap rounded-control px-1.5 text-support font-medium text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50";
  return <>
    <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
    {(count > 0 || queue.error) && <section ref={section} aria-label="Held follow-ups" className="group/tray mb-2 flex min-w-0 flex-col gap-1.5 overflow-hidden rounded-panel border border-border-subtle bg-composer/95 px-3 py-2.5 text-body" data-held-tray="">
    <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {/* When it goes out is always whole: in a narrow chat it takes a line of its own, and so do the buttons. */}
      <div className={cn("flex min-w-0 flex-1 items-center gap-2", (goesAtReset || limitPaused) && "basis-56 flex-wrap gap-y-0.5")}>
        <span className="shrink-0 text-body font-medium text-foreground/90">Queued messages</span>
        <span
          data-testid="held-count"
          className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-md bg-veil-strong px-1.5 text-support font-medium tabular-nums text-muted-foreground"
        >
          {count}
        </span>
        {queue.paused ? (
          <span
            className={cn("inline-flex items-center gap-1 text-body text-warning", limitPaused ? "min-w-0 [&_svg]:shrink-0" : "h-5 shrink-0")}
            data-testid="held-paused"
          >
            <Pause aria-hidden className="size-3" />{limitPaused ? limitWait : "Paused"}
          </span>
        ) : (
          <span className={cn("min-w-0 text-support text-muted-foreground/80", !goesAtReset && "truncate")} data-testid={goesAtReset ? "held-waits-for-limit" : undefined}>
            {goesAtReset ? (count === 1 ? limitWait : limitWait.replace(/^Goes/, "Go")) : "Sends after agent finishes working"}
          </span>
        )}
      </div>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {goesAtReset && count > 0 && <button type="button" className={headerButton} disabled={locked || !!editing} title="Send the first message now, for example on another model" onClick={() => void change({ type: "sendNow", id: queue.items[0].id })}>
          <Send aria-hidden className="size-3" />Send now
        </button>}
        {!busy && !goesAtReset && !queue.paused && !pauseOff && count > 0 && <button type="button" className={headerButton} disabled={locked || !!editing} onClick={() => void change({ type: "pause", paused: false })}>
          <Send aria-hidden className="size-3" />Send next
        </button>}
        {queue.paused
          ? <button type="button" disabled={locked} onClick={() => void change({ type: "pause", paused: false })}
              className={cn(headerButton, "px-2 text-foreground ring-1 ring-accent/45 hover:ring-accent")}>
              <Play aria-hidden className="size-3" />{limitPaused ? "Try now" : "Resume"}
            </button>
          : <button
              type="button"
              disabled={locked || !!pauseOff}
              title={pauseOff ?? undefined}
              onClick={() => void change({ type: "pause", paused: true })}
              className={cn(
                headerButton,
                count <= 1 && !goesAtReset && "opacity-0 transition-opacity group-hover/tray:opacity-100 focus-visible:opacity-100",
              )}
            >
              <Pause aria-hidden className="size-3" />{goesAtReset ? "Hold" : "Pause queue"}
            </button>}
        <button type="button" aria-expanded={expanded} aria-label={expanded ? "Hide held follow-ups" : "Show held follow-ups"}
          onClick={() => setExpanded(!expanded)} className="grid size-6 place-items-center rounded-control text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </button>
      </span>
    </div>
    {expanded && count > 0 && <ol className="flex max-h-[40vh] min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto scrollbar-thin">
      {queue.items.map((item, index) => {
        const attachments = [...item.images.map(image => ({ name: image.name ?? "Image", image: true })), ...(item.files ?? []).map(file => ({ name: file.name, image: false }))];
        const about = row?.(item.id);
        const rowLocked = locked || !!about?.locked;
        const drop = {
          onDragOver: (e: React.DragEvent) => { if (dragging && !locked) e.preventDefault(); },
          onDrop: (e: React.DragEvent) => { e.preventDefault(); if (dragging && dragging !== item.id) move(dragging, item.id); setDragging(null); },
        };
        if (editing?.id === item.id) {
          const empty = !editing.text.trim() && !attachments.length;
          return <li key={item.id} {...drop} className="tx-quiet grid gap-2 rounded-control p-2.5" data-testid="held-editor" data-owns-escape="">
            <div className="flex items-center gap-1.5 text-support font-medium text-accent"><Pencil aria-hidden className="size-3" />Editing held message {index + 1}</div>
            <textarea {...textProps} ref={editor} aria-label="Edit held follow-up" value={editing.text} rows={Math.min(6, editing.text.split("\n").length)}
              onChange={e => setEditing({ ...editing, text: e.target.value })}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                const chord = chordOf(e.nativeEvent);
                if (e.key === "Escape" || chord === "mod+enter" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) {
                  e.preventDefault(); e.stopPropagation();
                  if (e.key === "Escape") void finishEdit(false);
                  else void finishEdit(true, chord === "mod+enter");
                }
              }}
              disabled={locked} className="w-full resize-none bg-transparent px-1 text-body leading-relaxed text-foreground outline-none" />
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <EditButton label="Cancel" keycap="esc" shortcut="Escape" disabled={locked} onClick={() => void finishEdit(false)} />
              <EditButton label="Save" keycap="↵" shortcut="Enter" outline disabled={locked || empty} onClick={() => void finishEdit(true)} />
              <EditButton label="Save and send now" keycap={bindingText("mod+enter")} shortcut={ariaKeyShortcut("mod+enter") ?? ""} primary disabled={locked || empty} onClick={() => void finishEdit(true, true)} />
            </div>
          </li>;
        }
        const wentBack = movedBack === item.id;
        return <li key={item.id} {...drop}
          onKeyDown={e => {
            // The rows reorder from the keyboard too: Alt+Up and Alt+Down, as a list in the sidebar does.
            if (!e.altKey || locked || moveOff || editing || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
            e.preventDefault();
            if (e.key === "ArrowUp" && index > 0) move(item.id, queue.items[index - 1].id);
            if (e.key === "ArrowDown" && index < count - 1) move(item.id, queue.items[index + 2]?.id ?? null);
          }}
          className={cn("group/held -mx-1.5 flex min-h-9 min-w-0 items-center gap-1.5 rounded-control px-1.5 py-1 text-body text-foreground transition-colors hover:bg-surface-hover", wentBack && "bg-pill-waiting-bg/40 ring-1 ring-inset ring-warning/40")}>
          {count > 1 && (
            <button type="button" aria-label={`Drag follow-up ${index + 1}`} title={moveOff ?? "Drag to reorder (Alt+Up and Alt+Down from the keyboard)"} disabled={locked || !!moveOff}
              tabIndex={-1} draggable={!locked && !moveOff && !editing} onDragStart={e => { setDragging(item.id); e.dataTransfer.setData("text/plain", item.id); e.dataTransfer.effectAllowed = "move"; }}
              onDragEnd={() => setDragging(null)} className="-ml-1 shrink-0 cursor-grab text-faint opacity-0 transition-opacity group-hover/held:opacity-70 focus-visible:opacity-100 disabled:pointer-events-none"><GripVertical className="size-3.5" /></button>
          )}
          {count > 1 && <span className="w-4 shrink-0 font-mono text-support tabular-nums text-faint">{index + 1}</span>}
          {about?.author && <span className="max-w-32 shrink-0 truncate text-support text-muted-foreground" data-held-author="">{about.author}:</span>}
          <span className="min-w-0 flex-1 truncate text-body text-foreground/95" title={item.text}>{item.text || (item.images.length ? "Image attachment" : "Attached files")}</span>
          {attachments.map((attachment, i) => <span key={i} className="inline-flex h-5 min-w-0 max-w-32 shrink items-center gap-1 rounded-control bg-veil-strong px-1.5 text-support text-muted-foreground" title={attachment.name}>
            {attachment.image ? <Image aria-hidden className="size-3 shrink-0" /> : <FileText aria-hidden className="size-3 shrink-0" />}
            <span className="truncate">{attachment.name}</span>
          </span>)}
          {wentBack && <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-pill-waiting-bg px-1.5 text-support text-pill-waiting-fg" data-testid="held-moved-back">
            <Undo2 aria-hidden className="size-2.5" />moved back
          </span>}
          <span className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground">
            <RowButton label={`Send follow-up ${index + 1} now`} title={about?.locked ?? "Send now"} disabled={rowLocked || !!editing} onClick={() => void change({ type: "sendNow", id: item.id })}><ArrowRight /></RowButton>
            <RowButton label={`Edit follow-up ${index + 1}`} title={about?.locked ?? about?.editLocked ?? "Edit"} editId={item.id} disabled={rowLocked || !!about?.editLocked || !!editing || queue.next === item.id} onClick={() => {
              lastEdited.current = item.id;
              setEditing({ id: item.id, text: item.text, original: item.text });
            }}><Pencil /></RowButton>
            <RowButton label={`Delete follow-up ${index + 1}`} title={about?.locked ?? "Delete"} danger disabled={rowLocked || !!editing} onClick={() => void change({ type: "delete", id: item.id })}><Trash2 /></RowButton>
          </span>
        </li>;
      })}
      <li aria-hidden className="-mt-1 h-1" onDragOver={e => { if (dragging && !locked) e.preventDefault(); }} onDrop={e => { e.preventDefault(); if (dragging) move(dragging, null); setDragging(null); }} />
    </ol>}
    {/* Without a known time the line above says the same already. */}
    {queue.error && !limitPaused && (
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p role="alert" className="min-w-0 flex-1 text-body text-destructive">{queue.error}</p>
        {onOpenTerminal && /\bterminal\b/i.test(queue.error) && (
          <Button size="xs" variant="outline" type="button" onClick={onOpenTerminal} className="shrink-0">
            Open terminal
          </Button>
        )}
      </div>
    )}
    </section>}
  </>;
}

function RowButton({ label, title, editId, danger = false, disabled, onClick, children }: { label: string; title?: string; editId?: string; danger?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-label={label} title={title ?? label} data-edit-held={editId} disabled={disabled} onClick={onClick}
    className={cn(
      "grid size-6.5 place-items-center rounded-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5",
      danger ? "hover:bg-destructive/10 hover:text-destructive" : "hover:bg-surface-hover hover:text-foreground",
    )}>
    {children}
  </button>;
}

function EditButton({ label, keycap, shortcut, outline, primary, disabled, onClick }: { label: string; keycap: string; shortcut: string; outline?: boolean; primary?: boolean; disabled?: boolean; onClick: () => void }) {
  return <Button size="xs" variant="ghost" aria-label={label} aria-keyshortcuts={shortcut} disabled={disabled} onClick={onClick}
    className={cn("h-7 gap-1.5 px-2.5 text-body", primary ? "bg-foreground font-medium text-background hover:bg-foreground/90 hover:text-background" : "text-muted-foreground", outline && "hairline")}>
    {label}
    <kbd className={cn("rounded px-1 font-sans text-support", primary ? "text-background/70 ring-1 ring-background/20" : "text-faint ring-1 ring-hairline-strong")}>{keycap}</kbd>
  </Button>;
}
