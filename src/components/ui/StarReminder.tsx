import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ExternalLink, Star, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { hasEscapeOverlay, useHotkey } from "@/lib/hotkeys";

export interface StarReminderView {
  revision: number;
  visible: boolean;
  mode: "direct" | "browser" | null;
  busy: boolean;
  error: string | null;
}
const EMPTY: StarReminderView = { revision: 0, visible: false, mode: null, busy: false, error: null };

/**
 * Presentation also serves the development preview; no timers or side effects. The card floats beside the
 * conversation; the notice is one slim row in the page flow, for when no card fits beside it.
 */
export function StarNagCard({ view, onAction, onDismiss, variant = "card" }: {
  view: StarReminderView;
  onAction: () => void;
  onDismiss: () => void;
  variant?: "card" | "notice";
}) {
  useHotkey("escape", () => {
    // Editors, menus, pickers and dialogs keep their Escape behavior. Otherwise capture
    // the key before a tab's interrupt shortcut or xterm can interrupt an agent.
    if (hasEscapeOverlay() || document.activeElement?.closest(".editor-pane")) return false;
    if (!view.busy) onDismiss();
    return true;
  }, { enabled: view.visible, global: true, priority: 10 });

  if (!view.visible) return null;
  const actionLabel = view.busy ? (view.mode === "direct" ? "Starring…" : "Opening…") : view.mode === "direct" ? "Star on GitHub" : "Open GitHub";
  const actionIcon = view.busy ? <ProcessingMark size="icon" tone="current" decorative /> : view.mode === "direct" ? <Star aria-hidden /> : <ExternalLink aria-hidden />;
  if (variant === "notice") {
    return (
      <aside
        data-star-reminder
        data-variant="notice"
        aria-labelledby="star-reminder-title"
        aria-busy={view.busy}
        className="flex min-h-9 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-surface-subtle px-3 py-1 text-body text-foreground"
      >
        <h2 id="star-reminder-title" className="sr-only">Enjoying TerminalX?</h2>
        <Star aria-hidden className="size-3.5 shrink-0 text-warning" />
        <p className="min-w-0 flex-1 truncate text-muted-foreground">TerminalX is open source, a star helps others find it</p>
        {view.error ? <p role="status" className="min-w-0 truncate text-warning">{view.error}</p> : null}
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="secondary" onClick={onAction} disabled={view.busy}>{actionIcon}{actionLabel}</Button>
          <Button size="xs" variant="ghost" onClick={onDismiss} disabled={view.busy}>Later</Button>
        </div>
      </aside>
    );
  }
  return (
    <aside
      data-star-reminder
      aria-labelledby="star-reminder-title"
      aria-describedby="star-reminder-description"
      aria-busy={view.busy}
      className="pointer-events-auto max-h-[min(24rem,60vh)] w-full overflow-y-auto rounded-xl bg-popover p-3 text-popover-foreground tx-elevated animate-fade-in"
    >
      <div className="flex items-center gap-2">
        <Star aria-hidden className="size-4 shrink-0 text-warning" />
        <h2 id="star-reminder-title" className="min-w-0 flex-1 text-body font-medium">Enjoying TerminalX?</h2>
        <Button variant="ghost" size="icon-xs" aria-label="Dismiss" disabled={view.busy} onClick={onDismiss}><X /></Button>
      </div>
      <p id="star-reminder-description" className="mt-2 text-support leading-relaxed text-muted-foreground">
        TerminalX is open source. If it helped today, a GitHub star helps other developers find it.
      </p>
      {view.error ? <p role="status" className="mt-2 text-body text-warning">{view.error}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={onAction} disabled={view.busy}>{actionIcon}{actionLabel}</Button>
        <Button size="sm" variant="ghost" onClick={onDismiss} disabled={view.busy}>Later</Button>
      </div>
    </aside>
  );
}

/** A length in rem, in px at the window's current root font size. */
function rem(amount: number) {
  return amount * (Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
}

/** The width the conversation column may take, from `--conversation-max-width` (a length or a percentage). */
function conversationMaxWidth(from: Element, available: number) {
  const value = getComputedStyle(from).getPropertyValue("--conversation-max-width").trim();
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 780;
  return value.endsWith("%") ? (available * amount) / 100 : amount;
}

type Layout = { kind: "full" } | { kind: "shrunk"; width: number } | { kind: "inline" };

/**
 * How the reminder fits the main area's inset card. Beside the centred conversation column, bottom right just
 * above the status bar: at its full 20rem when that fits, narrower down to 16rem when only that fits. With less
 * room it would cover the conversation, so it becomes a notice in the page flow instead. Measured again when the
 * inset card, the conversation or the window changes size.
 */
function useLayout(ref: React.RefObject<HTMLElement | null>, enabled: boolean): Layout {
  const [layout, setLayout] = useState<Layout>({ kind: "full" });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const sheet = element.closest<HTMLElement>("[data-inset-sheet]") ?? element.parentElement;
    if (!sheet) return;
    const measure = () => {
      const area = sheet.getBoundingClientRect();
      // Not laid out yet: keep the card until there is something to measure.
      if (area.width <= 0) return;
      const conversation = [...sheet.querySelectorAll<HTMLElement>("[data-chat-scroller]")].map((node) => node.getBoundingClientRect()).find((box) => box.width > 0) ?? area;
      const column = Math.min(conversationMaxWidth(sheet, conversation.width), conversation.width);
      const columnRight = conversation.left + (conversation.width + column) / 2;
      const gap = Number.parseFloat(getComputedStyle(sheet).getPropertyValue("--card-gap")) || 8;
      const room = area.right - columnRight - 2 * gap;
      const next: Layout = room >= rem(20) ? { kind: "full" } : room >= rem(16) ? { kind: "shrunk", width: Math.floor(room) } : { kind: "inline" };
      setLayout((current) => current.kind === next.kind && (current.kind !== "shrunk" || current.width === (next as { width: number }).width) ? current : next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(sheet);
    for (const node of sheet.querySelectorAll("[data-chat-scroller]")) observer?.observe(node);
    globalThis.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener("resize", measure);
    };
  }, [ref, enabled]);
  return layout;
}

/* Places in the page flow that hold the notice: a session's, under its header, wins over the shell's fallback. */
const slots = new Map<HTMLElement, boolean>();
const slotListeners = new Set<() => void>();
let slotSnapshot: HTMLElement | null = null;
function refreshSlot() {
  const all = [...slots.keys()];
  slotSnapshot = all.find((el) => !slots.get(el)) ?? all[0] ?? null;
  for (const listener of slotListeners) listener();
}
function subscribeSlots(listener: () => void) {
  slotListeners.add(listener);
  return () => { slotListeners.delete(listener); };
}
function useNoticeSlot() {
  return useSyncExternalStore(subscribeSlots, () => slotSnapshot, () => null);
}

/**
 * Where the reminder shows as a slim notice when no card fits beside the conversation. It takes no space while
 * empty. `fallback` marks the shell's own place, used only when no view offers one.
 */
export function StarReminderSlot({ fallback = false, className }: { fallback?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    slots.set(element, fallback);
    refreshSlot();
    return () => {
      slots.delete(element);
      refreshSlot();
    };
  }, [fallback]);
  return <div ref={ref} data-star-reminder-slot={fallback ? "fallback" : ""} className={cn("flex shrink-0 empty:hidden", className)} />;
}

/**
 * A card floating over the main area's inset card (mounted there by the app shell). The backend owns eligibility,
 * persistence and actions.
 */
export function StarReminder() {
  const [preview] = useState(() => import.meta.env.DEV && new URLSearchParams(location.search).get("preview") === "star-reminder");
  const [view, setView] = useState<StarReminderView>(() => preview ? {
    ...EMPTY, visible: true, mode: new URLSearchParams(location.search).get("starMode") === "direct" ? "direct" : "browser",
  } : EMPTY);
  const revision = useRef(0);
  const submitting = useRef(false);

  function accept(next: StarReminderView) {
    if (next.revision < revision.current) return;
    revision.current = next.revision;
    setView(next);
  }

  useEffect(() => {
    if (preview) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const update = (next: StarReminderView) => { if (!disposed) accept(next); };
    // Subscribe before requesting a snapshot, and reject out-of-order replies.
    void listen<StarReminderView>("star_nag_changed", (event) => update(event.payload)).then((stop) => {
      if (disposed) { stop(); return; }
      unlisten = stop;
      void invoke<StarReminderView>("star_nag_ready").then(update).catch(() => {});
    }).catch(() => {});
    const typing = (event: Event) => {
      if (event instanceof KeyboardEvent && ["Alt", "Control", "Meta", "Shift"].includes(event.key)) return;
      void invoke("star_nag_input").catch(() => {});
    };
    window.addEventListener("keydown", typing, true);
    window.addEventListener("input", typing, true);
    window.addEventListener("compositionstart", typing, true);
    window.addEventListener("compositionend", typing, true);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("keydown", typing, true);
      window.removeEventListener("input", typing, true);
      window.removeEventListener("compositionstart", typing, true);
      window.removeEventListener("compositionend", typing, true);
    };
  }, [preview]);

  async function act(command: "star_nag_act" | "star_nag_dismiss") {
    if (submitting.current || view.busy) return;
    if (preview) { setView((current) => ({ ...current, visible: false })); return; }
    submitting.current = true;
    setView((current) => ({ ...current, busy: true, error: null }));
    try {
      accept(await invoke<StarReminderView>(command));
    } catch {
      setView((current) => ({ ...current, busy: false, error: "Couldn’t update the reminder. Please try again." }));
    } finally {
      submitting.current = false;
    }
  }

  return (
    <StarReminderDock visible={view.visible}>
      {(variant) => <StarNagCard variant={variant} view={view} onAction={() => void act("star_nag_act")} onDismiss={() => void act("star_nag_dismiss")} />}
    </StarReminderDock>
  );
}

/**
 * Out of the layout: it takes no space, so showing or hiding the card never moves anything under it. The notice is
 * drawn in its slot instead, in the page flow, where it never covers anything.
 */
function StarReminderDock({ visible, children }: { visible: boolean; children: (variant: "card" | "notice") => React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const layout = useLayout(ref, visible);
  const slot = useNoticeSlot();
  const inline = layout.kind === "inline" && slot != null;
  return (
    <>
      <div
        ref={ref}
        data-star-reminder-dock
        data-layout={layout.kind}
        style={layout.kind === "shrunk" ? { width: layout.width } : undefined}
        className="pointer-events-none absolute right-(--card-gap,8px) bottom-(--card-gap,8px) z-(--z-notice) flex w-80 max-w-[calc(100%-2*var(--card-gap,8px))] empty:hidden"
      >
        {inline ? null : children("card")}
      </div>
      {inline ? createPortal(children("notice"), slot) : null}
    </>
  );
}
