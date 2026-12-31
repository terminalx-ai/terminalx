import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ADD_TO_CHAT_CHORD, AddToChatPill, placePill, type PillPlace } from "@/components/ui/AddToChatPill";
import { useHotkey } from "@/lib/hotkeys";

/** Text the reader has selected: its two ends in the window, and what goes into the message box for it. */
export interface SelectionSpot {
  start: { top: number };
  end: { bottom: number; right: number };
  quote: () => string;
}

/** Sent on the document by a code editor whose own selection changed: it is not always the document's. */
export const EDITOR_SELECTION = "terminalx:editor-selection";

/** Where a file opened beside a chat puts what is selected in it: that chat's message box. Null without one. */
export const FileToChatContext = createContext<{ cwd: string; add: (text: string) => void } | null>(null);

/**
 * The document's selection when it begins inside an element matching `inside` and stays within `within`. Its end may be
 * anywhere there: three clicks on a paragraph end the selection at the start of what follows it.
 */
export function documentSelection(within: HTMLElement | null, inside: string, quote: (text: string) => string): SelectionSpot | null {
  const selection = window.getSelection();
  if (!within || !selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!within.contains(range.startContainer) || !within.contains(range.endContainer)) return null;
  const first = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  if (!first?.closest(inside)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const lines = [...range.getClientRects()].filter((line) => line.width > 0);
  const start = lines[0];
  const end = lines.at(-1);
  return start && end ? { start, end, quote: () => quote(text) } : null;
}

/**
 * The terminal's "Add to chat", for selected text in a reply or a file. `read` says what is selected in this surface,
 * and is asked again whenever the selection or the scroll position changes. Mounted inside `frame`, which is positioned.
 */
export function SelectionToChat({ frame, read, onAdd, enabled = true, bottomInset = 0, notice }: {
  frame: RefObject<HTMLElement | null>;
  read: () => SelectionSpot | null;
  onAdd: (text: string) => void;
  enabled?: boolean;
  /** Height of what lies over the foot of the frame. */
  bottomInset?: number;
  /** Said in the pill's place for a moment after adding, where the message box may be out of sight. */
  notice?: string;
}) {
  const [spot, setSpot] = useState<SelectionSpot | null>(null);
  const [place, setPlace] = useState<PillPlace | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  const latest = useRef(read);
  latest.current = read;

  useEffect(() => {
    if (!enabled) { setSpot(null); setSaid(null); return; }
    let pressed = false;
    let next = 0;
    const look = () => {
      cancelAnimationFrame(next);
      next = requestAnimationFrame(() => {
        // While the pointer still draws the selection, a pill would only be in its way.
        const found = pressed ? null : latest.current();
        setSpot(found);
        if (found) setSaid(null);
      });
    };
    const down = (event: PointerEvent) => {
      if (event.target instanceof Node && pill.current?.contains(event.target)) return;
      pressed = event.target instanceof Node && !!frame.current?.contains(event.target);
      if (pressed) look();
    };
    const up = () => { if (pressed) { pressed = false; look(); } };
    const scrolled = (event: Event) => { if (event.target instanceof Node && frame.current?.contains(event.target)) look(); };
    document.addEventListener("selectionchange", look);
    document.addEventListener(EDITOR_SELECTION, look);
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", look);
    look();
    return () => {
      cancelAnimationFrame(next);
      document.removeEventListener("selectionchange", look);
      document.removeEventListener(EDITOR_SELECTION, look);
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", look);
    };
  }, [enabled, frame]);

  useEffect(() => {
    if (!said) return;
    const timer = window.setTimeout(() => setSaid(null), 2500);
    return () => window.clearTimeout(timer);
  }, [said]);

  const box = frame.current?.getBoundingClientRect();
  // Scrolled out of its frame, a selection has no pill: it would point at something else.
  const seen = !!spot && !!box && spot.end.bottom > box.top && spot.start.top < box.bottom - bottomInset;
  useLayoutEffect(() => {
    if (!seen || !spot || !frame.current) return;
    const outer = frame.current.getBoundingClientRect();
    const size = pill.current?.getBoundingClientRect();
    const next = placePill(spot.start, spot.end, outer, { width: size?.width ?? 0, height: size?.height ?? 0 }, bottomInset);
    setPlace((now) => (now?.left === next.left && now.top === next.top ? now : next));
  }, [seen, spot, frame, bottomInset]);

  const add = useCallback(() => {
    const text = latest.current()?.quote();
    if (!text) return;
    window.getSelection()?.removeAllRanges();
    setSpot(null);
    setSaid(notice ?? null);
    onAdd(text);
  }, [onAdd, notice]);
  const pressed = useCallback(() => {
    // The focus is in this surface, or on something around it. In a field elsewhere the keys are not this selection's.
    const at = document.activeElement;
    if (!frame.current || (at && !at.contains(frame.current) && !frame.current.contains(at))) return false;
    add();
  }, [add, frame]);
  useHotkey(ADD_TO_CHAT_CHORD, pressed, { enabled: enabled && seen, global: true, priority: 10 });

  if (!seen && !said) return null;
  return <AddToChatPill ref={pill} testId="selection-add-to-chat" place={place} className="invisible" onAdd={seen ? add : undefined} notice={seen ? null : said} />;
}
