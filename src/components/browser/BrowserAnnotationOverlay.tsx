import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowUpRight, MapPin, Pencil, Send, Square, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { elementAtPagePoint } from "@/lib/browser";
import {
  addAnnotation,
  clamp01,
  removeAnnotation,
  updateAnnotationNote,
  type AnnotationTool,
  type BrowserAnnotation,
  type NormalizedPoint,
} from "@/lib/browserAnnotations";

interface PendingDraft {
  editingId: string | null;
  tool: AnnotationTool;
  start: NormalizedPoint;
  end: NormalizedPoint;
  note: string;
  selector: string | null;
}

const TOOLS: { id: AnnotationTool; label: string; icon: typeof Square }[] = [
  { id: "box", label: "Box", icon: Square },
  { id: "arrow", label: "Arrow", icon: ArrowUpRight },
  { id: "pin", label: "Pin", icon: MapPin },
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
}) {
  const [tool, setTool] = useState<AnnotationTool>("box");
  const [dragging, setDragging] = useState<{ start: NormalizedPoint; end: NormalizedPoint } | null>(null);
  const [draft, setDraft] = useState<PendingDraft | null>(null);
  const [hoveredSelector, setHoveredSelector] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const hoverTimerRef = useRef<number | null>(null);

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
        setDraft(null);
      } else {
        onExit();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onWindowKeyDown, { capture: true });
  }, [draft, onExit]);

  useEffect(() => () => {
    if (hoverTimerRef.current != null) window.clearTimeout(hoverTimerRef.current);
  }, []);

  const toNormalized = (clientX: number, clientY: number): NormalizedPoint | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const querySelectorAt = async (pt: NormalizedPoint): Promise<string | null> => {
    const cssX = pt.x * (pageSize.width || 1280);
    const cssY = pt.y * (pageSize.height || 800);
    return resolveSelector(pageId, cssX, cssY);
  };

  const onStagePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || draft) return;
    const pt = toNormalized(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    if (tool === "pin") {
      const initialSelector = hoveredSelector;
      setDraft({ editingId: null, tool: "pin", start: pt, end: pt, note: "", selector: initialSelector });
      void querySelectorAt(pt).then((sel) => {
        if (sel) setDraft((cur) => (cur && !cur.editingId ? { ...cur, selector: sel } : cur));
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
        void querySelectorAt(pt).then((sel) => setHoveredSelector(sel));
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
    setDraft({ editingId: null, tool, start, end, note: "", selector: initialSelector });
    void querySelectorAt(mid).then((sel) => {
      if (sel) setDraft((cur) => (cur && !cur.editingId ? { ...cur, selector: sel } : cur));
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
    setDraft(null);
  };

  const onNoteKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      saveDraft();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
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
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline bg-raised px-2.5 py-1.5">
        <div role="radiogroup" aria-label="Annotation tool" className="flex items-center gap-0.5 rounded-md bg-well p-0.5">
          {TOOLS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={tool === id}
              onClick={() => setTool(id)}
              data-testid={`annotation-tool-${id}`}
              className={cn(
                "flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                tool === id ? "bg-veil-strong font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon aria-hidden className="size-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        {hoveredSelector && (
          <span
            data-testid="annotation-hovered-selector"
            className="max-w-48 truncate rounded bg-veil px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
            title={hoveredSelector}
          >
            {hoveredSelector}
          </span>
        )}
        <span className="ml-auto hidden text-2xs text-faint sm:inline">Esc to exit</span>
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
                src={frozenSrc}
                alt={`Frozen screenshot of ${pageUrl}`}
                data-testid="annotation-frozen-image"
                className="block max-h-[60vh] max-w-full object-contain"
                draggable={false}
              />
            ) : (
              <div className="flex h-64 w-96 items-center justify-center bg-well text-xs text-muted-foreground">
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
                  <path d="M0,0 L6,3 L0,6 Z" fill="#e11d48" />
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
                  });
                }}
                style={{
                  left: `${(item.tool === "box" ? Math.min(item.start.x, item.end.x) : item.start.x) * 100}%`,
                  top: `${(item.tool === "box" ? Math.min(item.start.y, item.end.y) : item.start.y) * 100}%`,
                }}
                className="absolute -translate-x-1/2 -translate-y-1/2 grid size-5 place-items-center rounded-full border border-white bg-destructive font-mono text-2xs font-semibold text-white shadow-sm hover:scale-110"
              >
                {item.number}
              </button>
            ))}
          </div>

          {/* Inline note editor card */}
          {draft && (
            <div
              data-testid="annotation-note-editor"
              className="absolute inset-x-3 bottom-3 z-30 mx-auto max-w-md rounded-lg border border-hairline bg-popover p-3 shadow-lg"
            >
              <div className="mb-1.5 flex items-center gap-2 text-xs">
                <span className="grid size-5 shrink-0 place-items-center rounded-full bg-destructive font-mono text-2xs font-semibold text-white">
                  {draft.editingId ? notes.find((n) => n.id === draft.editingId)?.number ?? notes.length : notes.length + 1}
                </span>
                <span className="font-medium capitalize text-foreground">{draft.tool}</span>
                {draft.selector && (
                  <code className="min-w-0 truncate rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                    {draft.selector}
                  </code>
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
                  onClick={() => setDraft(null)}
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
            "flex shrink-0 flex-col border-hairline bg-background",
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
                  setDraft(null);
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
                Draw a box, arrow, or drop a pin on the screenshot to leave a note for the agent.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {notes.map((item) => (
                  <li
                    key={item.id}
                    data-testid={`annotation-note-item-${item.number}`}
                    className="group rounded-md border border-hairline bg-card p-2 text-xs"
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-destructive font-mono text-3xs font-semibold text-white">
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

  if (item.tool === "box") {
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
        fill="rgba(225, 29, 72, 0.12)"
        stroke="#e11d48"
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
        stroke="#e11d48"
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
      fill="rgba(225, 29, 72, 0.25)"
      stroke="#e11d48"
      strokeWidth="0.5"
      vectorEffect="non-scaling-stroke"
    />
  );
}
