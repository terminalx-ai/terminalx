import type { Ref } from "react";
import { MessageSquarePlus } from "@/icons";
import { cn } from "@/lib/cn";
import { ariaKeyShortcut, bindingText } from "@/lib/shortcuts";

/** The keys that add what is selected to the chat: the selection's own, ahead of the app's action on the same keys. */
export const ADD_TO_CHAT_CHORD = "mod+shift+l";

export interface PillPlace { left: number; top: number }

/**
 * Where the pill goes: under the selection's last line, inside the frame. Over its first line when there is no room
 * below. `start` and `end` are edges in the window; `bottomInset` is what covers the foot of the frame.
 */
export function placePill(
  start: { top: number },
  end: { bottom: number; right: number },
  frame: { left: number; top: number; width: number; height: number },
  pill: { width: number; height: number },
  bottomInset = 0,
): PillPlace {
  const gap = 6;
  const margin = 8;
  const below = end.bottom - frame.top + gap;
  const above = start.top - frame.top - gap - pill.height;
  const bottom = frame.height - bottomInset - margin - pill.height;
  const top = below <= bottom ? below : Math.max(margin, Math.min(bottom, above));
  const left = Math.max(margin, Math.min(frame.width - margin - pill.width, end.right - frame.left - pill.width));
  return { left: Math.round(left), top: Math.round(Math.max(margin, top)) };
}

/** "Add to chat" beside selected text: the same in a terminal, a reply and a file. It takes neither the focus nor the selection. */
export function AddToChatPill({ ref, testId, place, className, onAdd, pending = false, notice, error }: {
  ref?: Ref<HTMLDivElement>;
  testId: string;
  /** Null: not placed yet. */
  place: PillPlace | null;
  /** Classes for a pill with no place, e.g. a corner. */
  className?: string;
  /** Left out when nothing is selected and the pill only says how the last one went. */
  onAdd?: () => void;
  pending?: boolean;
  notice?: string | null;
  error?: string | null;
}) {
  return (
    <div ref={ref} data-testid={testId}
      className={cn("absolute z-20 flex max-w-[90%] items-center gap-1 rounded-full border border-card-edge bg-popover/95 px-1 py-0.5 text-dense shadow-elevated backdrop-blur-md", !place && className)}
      style={place ? { left: place.left, top: place.top } : undefined}>
      {onAdd && <button type="button" disabled={pending} onMouseDown={(event) => event.preventDefault()} onClick={onAdd}
        aria-label="Add to chat" aria-keyshortcuts={ariaKeyShortcut(ADD_TO_CHAT_CHORD) ?? ""}
        className="flex items-center gap-1.5 rounded-full py-1 pr-1 pl-2 whitespace-nowrap outline-none hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50">
        <MessageSquarePlus className="size-3.5 shrink-0" aria-hidden />
        <span>{pending ? "Adding…" : "Add to chat"}</span>
        <kbd className="rounded-[6px] bg-veil-strong px-1.5 py-px font-sans text-support font-medium text-foreground/80" aria-hidden>{bindingText(ADD_TO_CHAT_CHORD)}</kbd>
      </button>}
      {notice && <span role="status" className="px-2 py-1">{notice}</span>}
      {error && <p role="alert" className="px-2 py-1 text-destructive">{error}</p>}
    </div>
  );
}
