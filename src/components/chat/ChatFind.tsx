import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, CaseSensitive, Search, X } from "@/icons";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { SearchToggle } from "@/components/editor/SearchControls";
import { WithTooltip } from "@/components/ui/tooltip";
import { hasEscapeOverlay, keycaps, useHotkey, useShortcut } from "@/lib/hotkeys";
import { createChatSearchIndex, MAX_CHAT_MATCHES, searchTranscript } from "@/lib/chatSearch";
import { chatOwnsFocus, revealSearchRange, searchRangeRects, searchRanges } from "@/lib/chatSearchHighlights";
import { elementWithId, SEEK_ANCHOR_EVENT } from "@/lib/chatLinks";
import { READER_SCROLL_EVENT } from "@/lib/shellScroll";
import type { Transcript } from "@/lib/transcript";

export function useChatFind({ root, scroller, transcript, footerHeight, hasMoreOlder = false, olderLoadError, onEnsureAllLoaded }: {
  root: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  transcript: Transcript;
  footerHeight: number;
  hasMoreOlder?: boolean;
  /** Why the older part of the chat could not be read. */
  olderLoadError?: string | null;
  onEnsureAllLoaded?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [includeToolOutput, setIncludeToolOutput] = useState(true);
  const [selected, setSelected] = useState(0);
  const [rects, setRects] = useState<(ReturnType<typeof searchRangeRects>[number] & { active: boolean })[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [index] = useState(createChatSearchIndex);
  const hasQuery = query.trim().length > 0;
  // Defer indexing until the user enters a non-empty query so Cmd+F opens instantaneously.
  const sections = useMemo(() => open && hasQuery ? index(transcript) : [], [index, transcript, open, hasQuery]);
  const matches = useMemo(() => searchTranscript(sections, query, { matchCase, includeToolOutput }), [sections, query, matchCase, includeToolOutput]);
  const current = Math.min(selected, Math.max(0, matches.length - 1));
  const active = open ? matches[current] : undefined;
  const activeId = active?.section.id;
  const activeTurn = active?.section.turnKey;
  const occurrence = active?.occurrence;
  const disclosures = useMemo(() => new Set(active?.section.disclosures), [active]);
  const ownsFocus = () => chatOwnsFocus(root.current, document.activeElement);
  const close = () => {
    setOpen(false);
    if (previousFocus.current?.isConnected && root.current?.contains(previousFocus.current)) previousFocus.current.focus({ preventScroll: true });
    else root.current?.focus({ preventScroll: true });
  };
  const move = (back: boolean) => {
    if (matches.length) setSelected((current + (back ? -1 : 1) + matches.length) % matches.length);
  };
  useShortcut("files.find", () => {
    if (!ownsFocus()) return false;
    if (!open) previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  });
  useEffect(() => {
    if (open) input.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (open && hasMoreOlder) onEnsureAllLoaded?.();
  }, [open, hasMoreOlder, onEnsureAllLoaded]);
  useHotkey("escape", () => {
    if (!ownsFocus() || hasEscapeOverlay()) return false;
    close();
  }, { enabled: open, global: true, priority: 10 });
  useHotkey("mod+g", () => {
    if (!ownsFocus()) return false;
    move(false);
  }, { enabled: open });
  useHotkey("mod+shift+g", () => {
    if (!ownsFocus()) return false;
    move(true);
  }, { enabled: open });

  // Give the existing seek path the owning turn: it can mount just that turn, even thousands away.
  useEffect(() => {
    const chat = scroller.current;
    if (chat && activeId && activeTurn && !elementWithId(chat, activeId)) chat.dispatchEvent(new CustomEvent(SEEK_ANCHOR_EVENT, { detail: { id: activeId, turnKey: activeTurn } }));
  }, [scroller, activeId, activeTurn, occurrence, query, matchCase]);

  // A highlight belongs to this chat, so a hidden tab cannot clear another tab's results.
  const name = `chat-find-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  useEffect(() => {
    const chat = scroller.current;
    if (!open || !chat) return;
    const native = typeof Highlight !== "undefined" && typeof CSS !== "undefined" && !!CSS.highlights;
    let pending = true;
    let revealedNodes: [Node, Node] | undefined;
    // Syntax rendering can replace a scrolled code container. Keep this
    // selection visible across that replacement, until the reader takes over.
    const stopFollowing = () => { pending = false; revealedNodes = undefined; };
    const readerKey = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) stopFollowing();
    };
    let disposed = false;
    const paint = () => {
      if (disposed) return;
      const all: Range[] = [];
      let chosen: Range | undefined;
      for (const field of chat.querySelectorAll<HTMLElement>("[data-chat-search]")) {
        if (!includeToolOutput && field.hasAttribute("data-chat-search-tool")) continue;
        const ranges = searchRanges(field, query, matchCase, MAX_CHAT_MATCHES - all.length);
        all.push(...ranges);
        if (field.id === activeId) chosen = ranges[occurrence ?? 0];
      }
      if (native && typeof Highlight !== "undefined" && typeof CSS !== "undefined" && CSS.highlights) {
        CSS.highlights.set(name, new Highlight(...all));
        const highlight = new Highlight(...(chosen ? [chosen] : []));
        highlight.priority = 1;
        CSS.highlights.set(`${name}-active`, highlight);
      }
      if (chosen && (pending || revealedNodes?.some((node) => !chat.contains(node)))) {
        pending = false;
        revealedNodes = [chosen.startContainer, chosen.endContainer];
        chat.dispatchEvent(new Event(READER_SCROLL_EVENT));
        revealSearchRange(chosen, chat, footerHeight);
      }
      if (!native) setRects(all.flatMap((range) => searchRangeRects(range, chat, footerHeight).map((rect) => ({ ...rect, active: range === chosen }))));
    };
    paint();
    let rafId: number | null = null;
    const schedulePaint = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        paint();
      });
    };
    // Markdown syntax highlighting and virtual rows can finish after the find bar's commit.
    // Coalesce burst mutations during streaming to at most one DOM re-scan per animation frame.
    const observer = new MutationObserver(schedulePaint);
    observer.observe(chat, { childList: true, characterData: true, subtree: true });
    chat.addEventListener("wheel", stopFollowing, { passive: true });
    chat.addEventListener("touchstart", stopFollowing, { passive: true });
    chat.addEventListener("pointerdown", stopFollowing);
    chat.addEventListener("keydown", readerKey);
    const resize = new ResizeObserver(schedulePaint);
    if (!native) {
      resize.observe(chat);
      chat.addEventListener("scroll", schedulePaint, true);
      window.addEventListener("resize", schedulePaint);
    }
    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer.disconnect();
      chat.removeEventListener("wheel", stopFollowing);
      chat.removeEventListener("touchstart", stopFollowing);
      chat.removeEventListener("pointerdown", stopFollowing);
      chat.removeEventListener("keydown", readerKey);
      resize.disconnect();
      chat.removeEventListener("scroll", schedulePaint, true);
      window.removeEventListener("resize", schedulePaint);
      if (typeof CSS !== "undefined" && CSS.highlights) {
        CSS.highlights.delete(name);
        CSS.highlights.delete(`${name}-active`);
      }
    };
  }, [scroller, open, query, matchCase, includeToolOutput, activeId, occurrence, footerHeight, name]);

  // Until all of the chat is read, what is not found may still come.
  const partly = hasMoreOlder && !!onEnsureAllLoaded;
  const count = !query.trim() ? ""
    : matches.length ? `${current + 1} of ${matches.length}${matches.length === MAX_CHAT_MATCHES || partly ? "+" : ""}`
    : !partly ? "No matches"
    : olderLoadError ? "No matches so far"
    : <>Reading<span className="@max-[440px]/chat-find:sr-only"> earlier messages</span>…</>;

  // A compact card floating at the transcript's top right, over the reading rather than pushing it down.
  const bar = open ? <div role="search" aria-label="Find in chat" className="@container/chat-find absolute right-4 top-3 z-30 flex h-10 w-[min(480px,calc(100%-2rem))] items-center gap-1 rounded-lg border border-border-control bg-popover px-2 text-body shadow-elevated focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40" data-testid="chat-find">
    <style>{`::highlight(${name}) { background-color: #e4b64866; color: inherit; } ::highlight(${name}-active) { background-color: #e4b648; color: #171717; }`}</style>
    {rects.length > 0 && createPortal(rects.map((rect, i) => <span key={i} aria-hidden data-chat-search-highlight className="pointer-events-none fixed z-20" style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height, background: rect.active ? "#e4b64888" : "#e4b64844", outline: rect.active ? "1px solid #b78719" : undefined }} />), document.body)}
    <Search className="ml-0.5 size-3.5 shrink-0 text-faint" aria-hidden />
    <input ref={input} value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
      onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); move(event.shiftKey); } }}
      aria-label="Find in chat" placeholder="Find in chat…" spellCheck={false} autoComplete="off"
      className="h-full min-w-16 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-faint" />
    <span role="status" className="shrink-0 tabular-nums text-faint">{count}</span>
    <WithTooltip label="Previous match" keys={keycaps("mod+shift+g")}><Button variant="ghost" size="icon-xs" aria-label="Previous match" disabled={!matches.length} onClick={() => move(true)}><ArrowUp /></Button></WithTooltip>
    <WithTooltip label="Next match" keys={keycaps("mod+g")}><Button variant="ghost" size="icon-xs" aria-label="Next match" disabled={!matches.length} onClick={() => move(false)}><ArrowDown /></Button></WithTooltip>
    <SearchToggle label="Match case" pressed={matchCase} onClick={() => { setMatchCase(!matchCase); setSelected(0); }}><CaseSensitive className="size-3.5" /></SearchToggle>
    <Checkbox
      checked={includeToolOutput}
      onChange={(next) => { setIncludeToolOutput(next); setSelected(0); }}
      label="Tool output"
      title="Include tool output in search"
      className={cn("h-6 rounded-md px-1.5 transition-colors hover:bg-veil-raised", includeToolOutput && "bg-veil-raised text-foreground")}
    >
      <span>Tool{" "}<span className="@max-[380px]/chat-find:sr-only">output</span></span>
    </Checkbox>
    <WithTooltip label="Close find" keys={keycaps("escape")}><Button variant="ghost" size="icon-xs" aria-label="Close find" onClick={close}><X /></Button></WithTooltip>
    {partly && olderLoadError && <div role="alert" className="absolute inset-x-0 top-full mt-1 flex items-center gap-2 rounded-lg border border-border-control bg-popover px-2.5 py-1.5 shadow-elevated">
      <span className="line-clamp-2 min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]" title={olderLoadError}>Couldn't read earlier messages: {olderLoadError}</span>
      <Button variant="secondary" size="xs" className="shrink-0" onClick={onEnsureAllLoaded}>Try again</Button>
    </div>}
  </div> : null;
  return { bar, disclosures, hasMatch: !!active };
}
