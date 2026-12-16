import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowUpRight, Crosshair, MapPin, Pencil, Send, Square, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { elementAtPagePoint, elementInfoAtPagePoint } from "@/lib/browser";
import { drawnArea } from "@/lib/browserInput";
import {
  addAnnotation,
  clamp01,
  removeAnnotation,
  updateAnnotationNote,
  type AnnotationTool,
  type BrowserAnnotation,
  type NormalizedPoint,
  type PageElement,
} from "@/lib/browserAnnotations";

interface PendingDraft {
  editingId: string | null;
  tool: AnnotationTool;
  start: NormalizedPoint;
  end: NormalizedPoint;
  note: string;
  selector: string | null;
  element?: PageElement | null;
  /** The page was asked and couldn't say which element is there (G48). */
  elementUnread?: boolean;
}

const TOOLS: { id: AnnotationTool; label: string; icon: typeof Square }[] = [
  { id: "box", label: "Box", icon: Square },
  { id: "arrow", label: "Arrow", icon: ArrowUpRight },
  { id: "pin", label: "Pin", icon: MapPin },
  { id: "element", label: "Element", icon: Crosshair },
];

/**
 * Browser tab annotation overlay (PRO-250, design 06.09):
 * freezes the captured screenshot for Box / Arrow / Pin markup with editable
 * notes and optional hovered element selector while the live Chromium page
 * keeps running underneath. Escape exits without sending.
 */
export function BrowserAnnotationOverlay({
  pageId,
  pageUrl,
  pageSize,
  frozenSrc,
  notes,
  onNotesChange,
  onSend,
  onExit,
  sending = false,
  compact = false,
  resolveSelector = elementAtPagePoint,
  resolveElement = elementInfoAtPagePoint,
}: {
  pageId: string;
  pageUrl: string;
  pageSize: { width: number; height: number };
  frozenSrc: string;
  notes: BrowserAnnotation[];
  onNotesChange: (next: BrowserAnnotation[]) => void;
  onSend: () => void | Promise<void>;
  onExit: () => void;
  sending?: boolean;
  compact?: boolean;
  /** Optional override for element selector lookup (used in unit/WebKit tests). */
  resolveSelector?: (pageId: string, x: number, y: number) => Promise<string | null>;
  /** Optional override for the Element tool's lookup (used in unit tests). */
  resolveElement?: (pageId: string, x: number, y: number, full?: boolean) => Promise<PageElement | null>;
}) {
  const [tool, setTool] = useState<AnnotationTool>("box");
  const [dragging, setDragging] = useState<{ start: NormalizedPoint; end: NormalizedPoint } | null>(null);
  const [draft, setDraft] = useState<PendingDraft | null>(null);
  const [hoveredSelector, setHoveredSelector] = useState<string | null>(null);
  // The Element tool's element under the pointer, outlined on the screenshot.
  const [hoveredElement, setHoveredElement] = useState<PageElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const hoverTimerRef = useRef<number | null>(null);
  // Each lookup on the page takes a number; only the latest one's answer is used, so a slow
  // answer cannot land on a note started since, after Escape, or after the tool changed.
  const lookupRef = useRef(0);
  const nextLookup = () => ++lookupRef.current;
  const latestLookup = (seq: number) => seq === lookupRef.current;
  const closeDraft = () => {
    lookupRef.current += 1;
    setDraft(null);
  };

  useEffect(() => {
    if (draft) {
      requestAnimationFrame(() => noteInputRef.current?.focus());
    }
  }, [draft?.editingId, draft?.start.x, draft?.start.y]);

  useEffect(() => {
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (draft) {
        closeDraft();
      } else {
        onExit();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onWindowKeyDown, { capture: true });
  }, [draft, onExit]);

  useEffect(() => {
    lookupRef.current += 1;
    if (hoverTimerRef.current != null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setDragging(null);
    setDraft(null);
    setHoveredSelector(null);
    setHoveredElement(null);
  }, [pageId]);

  useEffect(() => () => {
    lookupRef.current += 1;
    if (hoverTimerRef.current != null) window.clearTimeout(hoverTimerRef.current);
  }, []);

  const toNormalized = (clientX: number, clientY: number): NormalizedPoint | null => {
    const img = imgRef.current;
    const imgRect = img?.getBoundingClientRect();
    const stageRect = stageRef.current?.getBoundingClientRect();
    const baseRect = imgRect && imgRect.width > 0 && imgRect.height > 0 ? imgRect : stageRect;
    if (!baseRect || baseRect.width <= 0 || baseRect.height <= 0) return null;
    const area =
      pageSize.width > 0 && pageSize.height > 0
        ? drawnArea(baseRect, pageSize, "center")
        : baseRect;
    if (area.width <= 0 || area.height <= 0) return null;
    return {
      x: clamp01((clientX - area.left) / area.width),
      y: clamp01((clientY - area.top) / area.height),
    };
  };

  const querySelectorAt = async (pt: NormalizedPoint): Promise<string | null> => {
    const cssX = pt.x * (pageSize.width || 1280);
    const cssY = pt.y * (pageSize.height || 800);
    return resolveSelector(pageId, cssX, cssY);
  };

  const toPagePoint = (pt: NormalizedPoint) => ({ x: pt.x * (pageSize.width || 1280), y: pt.y * (pageSize.height || 800) });

  /** An element's box on the screenshot, as a note's start and end. */
  const elementBox = (element: PageElement) => {
    const width = pageSize.width || 1280;
    const height = pageSize.height || 800;
    return {
      start: { x: clamp01(element.rect.x / width), y: clamp01(element.rect.y / height) },
      end: { x: clamp01((element.rect.x + element.rect.width) / width), y: clamp01((element.rect.y + element.rect.height) / height) },
    };
  };

  /** The element at `pt`: with its HTML for a note, or only where it is and its selector while hovering. */
  const elementAt = (pt: NormalizedPoint, full = true) => {
    const page = toPagePoint(pt);
    return resolveElement(pageId, page.x, page.y, full);
  };

  const onStagePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || draft) return;
    const pt = toNormalized(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    if (tool === "element") {
      // The element already outlined, else the point, until the page says what is there.
      const known = hoveredElement;
      setDraft({ editingId: null, tool: "element", ...(known ? elementBox(known) : { start: pt, end: pt }), note: "", selector: known?.selector ?? null, element: known });
      const seq = nextLookup();
      void elementAt(pt).then((element) => {
        if (!latestLookup(seq)) return;
        if (element) setDraft((cur) => (cur && !cur.editingId && cur.tool === "element" ? { ...cur, ...elementBox(element), selector: element.selector, element, elementUnread: false } : cur));
        // Nothing read: said so, unless the outline already named the element.
        else setDraft((cur) => (cur && !cur.editingId && cur.tool === "element" && !cur.element ? { ...cur, elementUnread: true } : cur));
      });
      return;
    }
    if (tool === "pin") {
      const initialSelector = hoveredSelector;
      setDraft({ editingId: null, tool: "pin", start: pt, end: pt, note: "", selector: initialSelector });
      const seq = nextLookup();
      void querySelectorAt(pt).then((sel) => {
        if (sel && latestLookup(seq)) setDraft((cur) => (cur && !cur.editingId && cur.tool === "pin" ? { ...cur, selector: sel } : cur));
      });
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging({ start: pt, end: pt });
  };

  const onStagePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const pt = toNormalized(e.clientX, e.clientY);
    if (!pt) return;
    if (dragging) {
      setDragging((cur) => (cur ? { ...cur, end: pt } : null));
      return;
    }
    if (!draft) {
      if (hoverTimerRef.current != null) window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = window.setTimeout(() => {
        const seq = nextLookup();
        if (tool === "element") {
          void elementAt(pt, false).then((element) => {
            if (!latestLookup(seq)) return;
            setHoveredElement(element);
            setHoveredSelector(element?.selector ?? null);
          });
        } else {
          void querySelectorAt(pt).then((sel) => { if (latestLookup(seq)) setHoveredSelector(sel); });
        }
      }, 140);
    }
  };

  const finishDrag = (pt: NormalizedPoint | null) => {
    if (!dragging) return;
    const end = pt ?? dragging.end;
    const start = dragging.start;
    setDragging(null);
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    const initialSelector = hoveredSelector;
    const drawn = tool;
    setDraft({ editingId: null, tool: drawn, start, end, note: "", selector: initialSelector });
    const seq = nextLookup();
    void querySelectorAt(mid).then((sel) => {
      if (sel && latestLookup(seq)) setDraft((cur) => (cur && !cur.editingId && cur.tool === drawn ? { ...cur, selector: sel } : cur));
    });
  };

  const onStagePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    finishDrag(toNormalized(e.clientX, e.clientY));
  };

  const saveDraft = () => {
    if (!draft || !draft.note.trim()) return;
    if (draft.editingId) {
      onNotesChange(updateAnnotationNote(notes, draft.editingId, draft.note, draft.selector));
    } else {
      onNotesChange(addAnnotation(notes, draft));
    }
    closeDraft();
  };

  const onNoteKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      saveDraft();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeDraft();
    }
  };

  const sendLabel =
    notes.length === 1
      ? "Send 1 note to the agent"
      : `Send ${notes.length} notes to the agent`;

  return (
    <div
      role="dialog"
      aria-label="Browser annotations"
      data-testid="browser-annotation-overlay"
      className="absolute inset-0 z-20 flex flex-col bg-background/95 backdrop-blur-xs"
    >
      {/* Annotation toolbar */}
      <div className="flex shrink-0 flex-nowrap items-center gap-1.5 border-b border-hairline bg-card px-2.5 py-2">
        <div role="radiogroup" aria-label="Annotation tool" className="scrollbar-none flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-full bg-well p-0.5 shadow-hairline">
          {TOOLS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={tool === id}
              onClick={() => {
                lookupRef.current += 1;
                setTool(id);
                setHoveredElement(null);
              }}
              data-testid={`annotation-tool-${id}`}
              className={cn(
                "flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @[440px]:px-2.5",
                tool === id ? "bg-selected text-foreground shadow-hairline" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon aria-hidden className="size-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        {hoveredSelector && (
          <span
            data-testid="annotation-hovered-selector"
            className="hidden min-w-0 max-w-48 truncate rounded-full bg-veil px-2 py-0.5 font-mono text-2xs text-muted-foreground @[480px]:inline-block"
            title={hoveredSelector}
          >
            {hoveredSelector}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <span className="hidden text-2xs text-faint @[520px]:inline">Esc to exit</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close annotations"
            onClick={onExit}
            data-testid="annotation-close"
          >
            <X />
          </Button>
        </div>
      </div>

      {/* Main workspace: frozen screenshot stage + note list */}
      <div className={cn("flex min-h-0 flex-1", compact ? "flex-col" : "flex-row")}>
        {/* Frozen screenshot & SVG markup layer */}
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-well/80 p-2">
          <div
            ref={stageRef}
            data-testid="annotation-stage"
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
            onPointerCancel={() => setDragging(null)}
            className="relative max-h-full max-w-full cursor-crosshair select-none overflow-hidden rounded border border-hairline shadow-sm"
          >
            {frozenSrc ? (
              <img
                ref={imgRef}
                src={frozenSrc}
                alt={`Frozen screenshot of ${pageUrl}`}
                data-testid="annotation-frozen-image"
                className="block max-h-full max-w-full object-contain"
                draggable={false}
              />
            ) : (
              <div className="flex h-64 w-full max-w-96 min-w-48 items-center justify-center bg-well px-4 text-xs text-muted-foreground">
                Capturing page frame…
              </div>
            )}

            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden
              className="pointer-events-none absolute inset-0 size-full"
            >
              <defs>
                <marker id="tx-ann-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6 Z" fill="var(--destructive, #dc2626)" />
                </marker>
              </defs>
              {notes.map((item) => (
                <AnnotationSvgShape key={item.id} item={item} />
              ))}
              {dragging && (
                <AnnotationSvgShape
                  item={{
                    id: "preview",
                    number: notes.length + 1,
                    tool,
                    start: dragging.start,
                    end: dragging.end,
                    note: "",
                  }}
                  preview
                />
              )}
              {draft && !draft.editingId && (
                <AnnotationSvgShape
                  item={{
                    id: "draft",
                    number: notes.length + 1,
                    tool: draft.tool,
                    start: draft.start,
                    end: draft.end,
                    note: "",
                  }}
                  preview
                />
              )}
            </svg>

            {tool === "element" && hoveredElement && !draft && (() => {
              const box = elementBox(hoveredElement);
              return (
                <div
                  aria-hidden
                  data-testid="annotation-element-outline"
                  className="pointer-events-none absolute rounded-sm border-2 border-ring bg-ring/10"
                  style={{
                    left: `${box.start.x * 100}%`,
                    top: `${box.start.y * 100}%`,
                    width: `${(box.end.x - box.start.x) * 100}%`,
                    height: `${(box.end.y - box.start.y) * 100}%`,
                  }}
                />
              );
            })()}

            {/* Numbered interactive badges */}
            {notes.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-label={`Edit note ${item.number}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setDraft({
                    editingId: item.id,
                    tool: item.tool,
                    start: item.start,
                    end: item.end,
                    note: item.note,
                    selector: item.selector ?? null,
                    element: item.element ?? null,
                  });
                }}
                style={{
                  left: `clamp(10px, ${(item.tool === "box" || item.tool === "element" ? Math.min(item.start.x, item.end.x) : item.start.x) * 100}%, calc(100% - 10px))`,
                  top: `clamp(10px, ${(item.tool === "box" || item.tool === "element" ? Math.min(item.start.y, item.end.y) : item.start.y) * 100}%, calc(100% - 10px))`,
                }}
                className="absolute -translate-x-1/2 -translate-y-1/2 grid size-5 place-items-center rounded-full border border-background bg-destructive font-mono text-2xs font-semibold text-destructive-foreground shadow-sm hover:scale-110"
              >
                {item.number}
              </button>
            ))}
          </div>

          {/* Inline note editor card */}
          {draft && (
            <div
              data-testid="annotation-note-editor"
              className="absolute inset-x-3 bottom-3 z-30 mx-auto max-w-md rounded-2xl border border-card-edge bg-popover/95 p-3.5 shadow-elevated backdrop-blur-md"
            >
              <div className="mb-1.5 flex items-center gap-2 text-xs">
                <span className="grid size-5 shrink-0 place-items-center rounded-full bg-destructive font-mono text-2xs font-semibold text-destructive-foreground">
                  {draft.editingId ? notes.find((n) => n.id === draft.editingId)?.number ?? notes.length : notes.length + 1}
                </span>
                <span className="font-medium capitalize text-foreground">{draft.tool}</span>
                {draft.selector && (
                  <code className="min-w-0 truncate rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                    {draft.selector}
                  </code>
                )}
                {draft.tool === "element" && draft.elementUnread && (
                  <span role="status" className="min-w-0 truncate text-warning" data-testid="annotation-element-unread">Couldn’t read the element</span>
                )}
              </div>
              <textarea
                ref={noteInputRef}
                aria-label="Annotation note"
                placeholder="Describe what should change here…"
                rows={2}
                value={draft.note}
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                onKeyDown={onNoteKeyDown}
                data-testid="annotation-note-input"
                className="block w-full resize-none rounded-md border border-hairline bg-well px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
              />
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={closeDraft}
                  data-testid="annotation-note-cancel"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!draft.note.trim()}
                  onClick={saveDraft}
                  data-testid="annotation-note-save"
                >
                  Save note ↵
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Notes list & send footer */}
        <aside
          aria-label="Annotation notes"
          className={cn(
            "flex shrink-0 flex-col border-hairline bg-card",
            compact ? "max-h-[42%] border-t" : "w-72 border-l",
          )}
        >
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-hairline px-3">
            <span className="text-xs font-medium text-foreground" data-testid="annotation-notes-heading">
              Notes {notes.length > 0 ? notes.length : ""}
            </span>
            {notes.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  onNotesChange([]);
                  closeDraft();
                }}
                data-testid="annotation-clear-all"
                className="text-2xs text-muted-foreground hover:text-destructive"
              >
                Clear all
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2 scrollbar-thin" data-testid="annotation-notes-list">
            {notes.length === 0 ? (
              <p className="px-1 py-4 text-center text-xs text-muted-foreground">
                Draw a box or arrow, drop a pin, or pick an element on the screenshot to leave a note for the agent.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {notes.map((item) => (
                  <li
                    key={item.id}
                    data-testid={`annotation-note-item-${item.number}`}
                    className="group rounded-xl border border-hairline bg-surface-subtle p-2.5 text-xs"
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-destructive font-mono text-3xs font-semibold text-destructive-foreground">
                        {item.number}
                      </span>
                      <div className="min-w-0 flex-1">
                        {item.selector && (
                          <div className="mb-0.5 truncate font-mono text-2xs text-muted-foreground" title={item.selector}>
                            {item.selector}
                          </div>
                        )}
                        <p className="whitespace-pre-wrap break-words text-xs text-foreground">{item.note}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                        <button
                          type="button"
                          aria-label={`Edit note ${item.number}`}
                          onClick={() =>
                            setDraft({
                              editingId: item.id,
                              tool: item.tool,
                              start: item.start,
                              end: item.end,
                              note: item.note,
                              selector: item.selector ?? null,
                              element: item.element ?? null,
                            })
                          }
                          className="rounded p-1 text-faint hover:bg-veil-raised hover:text-foreground"
                        >
                          <Pencil className="size-3" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete note ${item.number}`}
                          onClick={() => onNotesChange(removeAnnotation(notes, item.id))}
                          className="rounded p-1 text-faint hover:bg-veil-raised hover:text-destructive"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="shrink-0 border-t border-hairline p-2">
            <Button
              type="button"
              size="sm"
              className="w-full gap-1.5"
              disabled={notes.length === 0 || sending}
              onClick={() => void onSend()}
              data-testid="annotation-send-button"
            >
              <Send className="size-3.5" />
              <span>{sending ? "Sending…" : sendLabel}</span>
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}

function AnnotationSvgShape({ item, preview = false }: { item: BrowserAnnotation; preview?: boolean }) {
  const x1 = item.start.x * 100;
  const y1 = item.start.y * 100;
  const x2 = item.end.x * 100;
  const y2 = item.end.y * 100;

  if (item.tool === "box" || item.tool === "element") {
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    const w = Math.max(0.5, Math.abs(x2 - x1));
    const h = Math.max(0.5, Math.abs(y2 - y1));
    return (
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        fill="color-mix(in oklab, var(--destructive, #dc2626) 14%, transparent)"
        stroke="var(--destructive, #dc2626)"
        strokeWidth="0.6"
        strokeDasharray={preview ? "1.5 1" : undefined}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  if (item.tool === "arrow") {
    return (
      <line
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke="var(--destructive, #dc2626)"
        strokeWidth="0.6"
        strokeDasharray={preview ? "1.5 1" : undefined}
        markerEnd="url(#tx-ann-arrow)"
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  return (
    <circle
      cx={x1}
      cy={y1}
      r="1.2"
      fill="color-mix(in oklab, var(--destructive, #dc2626) 24%, transparent)"
      stroke="var(--destructive, #dc2626)"
      strokeWidth="0.5"
      vectorEffect="non-scaling-stroke"
    />
  );
}
