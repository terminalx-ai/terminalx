import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { Crosshair, Pencil, Send, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  createVisualAnnotation,
  extractFiberSourceFromElement,
  formatElementAnnotationForPrompt,
  formatTargetHeading,
  removeVisualAnnotation,
  updateVisualAnnotationNote,
  type ElementAnnotationTarget,
  type ExtractFiberOptions,
  type VisualElementAnnotation,
} from "@/lib/reactFiberAnnotator";

export interface VisualAnnotatorOverlayProps {
  /** Whether the visual annotator overlay is active. */
  active: boolean;
  /** Optional preview container whose DOM descendants can be hovered and inspected directly. */
  containerRef?: RefObject<HTMLElement | null>;
  /**
   * Optional custom point inspector (e.g. CDP `Runtime.evaluate` against an embedded
   * browser or sandboxed iframe). Takes client viewport coordinates `(x, y)`.
   */
  inspectPoint?: (
    x: number,
    y: number,
  ) => ElementAnnotationTarget | null | Promise<ElementAnnotationTarget | null>;
  /** Optional page or preview URL included in emitted prompt blocks. */
  pageUrl?: string | null;
  /** Options passed to `extractFiberSourceFromElement`. */
  fiberOptions?: ExtractFiberOptions;
  /** Controlled annotations list. Omit to let the overlay manage its own state. */
  annotations?: VisualElementAnnotation[];
  /** Called whenever annotations change. */
  onAnnotationsChange?: (next: VisualElementAnnotation[]) => void;
  /**
   * Called when the user emits annotations into the active chat prompt.
   * Receives the formatted `ComponentName (src/path/File.tsx:42)` + note block
   * and the raw structured annotations.
   */
  onEmitToPrompt: (
    promptBlock: string,
    annotations: VisualElementAnnotation[],
  ) => void | Promise<void>;
  /** Called when the user closes the overlay (close button or Escape). */
  onClose?: () => void;
  /** Compact stacked layout for narrow side panes. */
  compact?: boolean;
  className?: string;
}

interface PendingDraft {
  editingId: string | null;
  target: ElementAnnotationTarget;
  note: string;
}

function defaultInspectElementAt(
  clientX: number,
  clientY: number,
  container: HTMLElement | null,
  overlayRoot: HTMLElement | null,
  fiberOptions?: ExtractFiberOptions,
): ElementAnnotationTarget | null {
  if (typeof document === "undefined") return null;

  let candidate: Element | null = null;
  if (typeof document.elementsFromPoint === "function") {
    const stack = document.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      if (overlayRoot && overlayRoot.contains(el)) continue;
      if (container && !container.contains(el)) continue;
      candidate = el;
      break;
    }
  } else if (typeof document.elementFromPoint === "function") {
    const el = document.elementFromPoint(clientX, clientY);
    if (el && (!overlayRoot || !overlayRoot.contains(el)) && (!container || container.contains(el))) {
      candidate = el;
    }
  }

  return extractFiberSourceFromElement(candidate, fiberOptions);
}

/**
 * React-Fiber visual element annotator overlay (PRO-615).
 *
 * Highlights hovered DOM/preview elements with their React component name and
 * `_debugSource` (`file:line`), lets the user attach notes to selected elements,
 * and emits exact `ComponentName (src/path/File.tsx:42)` + note blocks into the
 * active chat prompt.
 */
export function VisualAnnotatorOverlay({
  active,
  containerRef,
  inspectPoint,
  pageUrl,
  fiberOptions,
  annotations: controlledAnnotations,
  onAnnotationsChange,
  onEmitToPrompt,
  onClose,
  compact = false,
  className,
}: VisualAnnotatorOverlayProps) {
  const [internalAnnotations, setInternalAnnotations] = useState<VisualElementAnnotation[]>([]);
  const annotations = controlledAnnotations ?? internalAnnotations;

  const [hoveredTarget, setHoveredTarget] = useState<ElementAnnotationTarget | null>(null);
  const [draft, setDraft] = useState<PendingDraft | null>(null);
  const [emitting, setEmitting] = useState(false);

  const overlayRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const hoverReqIdRef = useRef(0);

  const updateAnnotations = useCallback(
    (next: VisualElementAnnotation[]) => {
      if (controlledAnnotations === undefined) {
        setInternalAnnotations(next);
      }
      onAnnotationsChange?.(next);
    },
    [controlledAnnotations, onAnnotationsChange],
  );

  useEffect(() => {
    if (!active) {
      setHoveredTarget(null);
      setDraft(null);
    }
  }, [active]);

  useEffect(() => {
    if (draft) {
      requestAnimationFrame(() => noteInputRef.current?.focus());
    }
  }, [draft?.editingId, draft?.target.selector]);

  useEffect(() => {
    if (!active) return;
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (draft) {
        setDraft(null);
      } else {
        onClose?.();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onWindowKeyDown, { capture: true });
  }, [active, draft, onClose]);

  const inspectAt = useCallback(
    async (clientX: number, clientY: number): Promise<ElementAnnotationTarget | null> => {
      if (inspectPoint) {
        return await inspectPoint(clientX, clientY);
      }
      return defaultInspectElementAt(
        clientX,
        clientY,
        containerRef?.current ?? null,
        overlayRef.current,
        fiberOptions,
      );
    },
    [inspectPoint, containerRef, fiberOptions],
  );

  const toStageRelativeRect = (rect: ElementAnnotationTarget["rect"]) => {
    const stage = stageRef.current;
    if (!stage) return rect;
    const stageRect = stage.getBoundingClientRect();
    return {
      x: rect.x - stageRect.left,
      y: rect.y - stageRect.top,
      width: rect.width,
      height: rect.height,
    };
  };

  const handleStageMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    if (draft) return;
    const reqId = ++hoverReqIdRef.current;
    const { clientX, clientY } = e;
    void inspectAt(clientX, clientY).then((target) => {
      if (hoverReqIdRef.current === reqId) {
        setHoveredTarget(target);
      }
    });
  };

  const handleStageMouseLeave = () => {
    if (!draft) {
      hoverReqIdRef.current += 1;
      setHoveredTarget(null);
    }
  };

  const handleStageClick = (e: MouseEvent<HTMLDivElement>) => {
    if (draft) return;
    e.preventDefault();
    e.stopPropagation();
    const { clientX, clientY } = e;
    void inspectAt(clientX, clientY).then((target) => {
      if (!target) return;
      setHoveredTarget(target);
      setDraft({ editingId: null, target, note: "" });
    });
  };

  const saveDraft = () => {
    if (!draft || !draft.note.trim()) return;
    if (draft.editingId) {
      updateAnnotations(updateVisualAnnotationNote(annotations, draft.editingId, draft.note));
    } else {
      updateAnnotations(createVisualAnnotation(annotations, draft.target, draft.note));
    }
    setDraft(null);
  };

  const handleNoteKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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

  const handleEmit = async () => {
    if (annotations.length === 0 || emitting) return;
    const block = formatElementAnnotationForPrompt(annotations, { pageUrl });
    if (!block) return;
    setEmitting(true);
    try {
      await onEmitToPrompt(block, annotations);
    } finally {
      setEmitting(false);
    }
  };

  if (!active) return null;

  const activeHighlight = draft?.target ?? hoveredTarget;
  const highlightBox = activeHighlight ? toStageRelativeRect(activeHighlight.rect) : null;
  const activeHeading = activeHighlight ? formatTargetHeading(activeHighlight) : null;
  const emitLabel =
    annotations.length === 1
      ? "Insert 1 annotation into prompt"
      : `Insert ${annotations.length} annotations into prompt`;

  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-label="Visual element annotator"
      data-testid="visual-annotator-overlay"
      className={cn(
        "absolute inset-0 z-30 flex flex-col bg-background/10",
        className,
      )}
    >
      {/* Toolbar */}
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-raised/95 px-2.5 py-1.5 backdrop-blur-xs">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Crosshair aria-hidden className="size-3.5 text-accent" />
          <span>Inspect &amp; Annotate</span>
        </span>
        {activeHeading ? (
          <span
            data-testid="visual-annotator-hovered-badge"
            className="max-w-72 truncate rounded bg-veil px-1.5 py-0.5 font-mono text-2xs text-foreground"
            title={activeHeading}
          >
            {activeHeading}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">
            Hover and click any element to inspect its React component &amp; source line
          </span>
        )}
        <span className="ml-auto hidden text-2xs text-faint sm:inline">Esc to exit</span>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close visual annotator"
            data-testid="visual-annotator-close"
            onClick={onClose}
          >
            <X />
          </Button>
        )}
      </div>

      {/* Main layout: transparent inspection stage + annotation list sidebar */}
      <div className={cn("flex min-h-0 flex-1", compact ? "flex-col" : "flex-row")}>
        {/* Inspection stage */}
        <div
          ref={stageRef}
          data-testid="visual-annotator-stage"
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          onClick={handleStageClick}
          className="relative min-h-0 flex-1 cursor-crosshair overflow-hidden"
        >
          {/* Highlight box for hovered or selected element */}
          {highlightBox && activeHighlight && (
            <div
              data-testid="visual-annotator-highlight"
              style={{
                left: `${highlightBox.x}px`,
                top: `${highlightBox.y}px`,
                width: `${Math.max(4, highlightBox.width)}px`,
                height: `${Math.max(4, highlightBox.height)}px`,
              }}
              className="pointer-events-none absolute rounded-xs border-2 border-accent bg-accent/10 transition-[left,top,width,height] duration-75"
            >
              <div className="absolute -top-6 left-0 max-w-80 truncate rounded bg-accent px-1.5 py-0.5 font-mono text-2xs font-medium text-accent-foreground shadow-sm">
                {activeHeading}
              </div>
            </div>
          )}

          {/* Numbered pins for saved annotations */}
          {annotations.map((ann) => {
            const box = toStageRelativeRect(ann.target.rect);
            return (
              <div
                key={ann.id}
                data-testid={`visual-annotator-pin-${ann.index}`}
                style={{ left: `${box.x}px`, top: `${box.y}px` }}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 flex size-5 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground shadow-sm ring-2 ring-background"
              >
                {ann.index}
              </div>
            );
          })}

          {/* Inline note editor popover when an element is selected */}
          {draft && (
            <div
              data-testid="visual-annotator-editor"
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-3 left-3 right-3 z-10 mx-auto max-w-md rounded-lg border border-border bg-raised p-3 shadow-lg"
            >
              <div className="mb-1.5 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div
                    data-testid="visual-annotator-editor-heading"
                    className="truncate font-mono text-xs font-medium text-foreground"
                  >
                    {formatTargetHeading(draft.target)}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                    {draft.target.selector}
                    {draft.target.ariaRole ? ` · ${draft.target.ariaRole}` : ""}
                    {draft.target.ariaName ? ` "${draft.target.ariaName}"` : ""}
                  </div>
                  {draft.target.ownerStack.length > 1 && (
                    <div
                      data-testid="visual-annotator-owner-stack"
                      className="mt-0.5 truncate text-2xs text-faint"
                    >
                      {draft.target.ownerStack
                        .slice()
                        .reverse()
                        .map((f) => f.name)
                        .join(" > ")}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Cancel annotation"
                  data-testid="visual-annotator-cancel"
                  onClick={() => setDraft(null)}
                >
                  <X />
                </Button>
              </div>
              <textarea
                ref={noteInputRef}
                data-testid="visual-annotator-note-input"
                rows={2}
                value={draft.note}
                onChange={(e) => setDraft((cur) => (cur ? { ...cur, note: e.target.value } : null))}
                onKeyDown={handleNoteKeyDown}
                placeholder="Describe the change you want on this component…"
                className="w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
              />
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setDraft(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  data-testid="visual-annotator-save"
                  disabled={!draft.note.trim()}
                  onClick={saveDraft}
                >
                  {draft.editingId ? "Update note" : "Add annotation"}
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Annotations list & emit footer */}
        <aside
          className={cn(
            "flex shrink-0 flex-col border-hairline bg-raised/95 backdrop-blur-xs",
            compact ? "max-h-56 border-t" : "w-72 border-l",
          )}
        >
          <div className="flex items-center justify-between border-b border-hairline px-3 py-2">
            <span className="text-xs font-medium text-foreground">
              Annotations ({annotations.length})
            </span>
            {annotations.length > 0 && (
              <button
                type="button"
                data-testid="visual-annotator-clear-all"
                onClick={() => updateAnnotations([])}
                className="text-2xs text-muted-foreground hover:text-foreground"
              >
                Clear all
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {annotations.length === 0 ? (
              <p className="px-1 py-4 text-center text-2xs text-muted-foreground">
                Click an element in the preview to pin a React source annotation.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {annotations.map((ann) => (
                  <li
                    key={ann.id}
                    data-testid={`visual-annotator-item-${ann.index}`}
                    className="rounded-md border border-hairline bg-background p-2 text-xs"
                  >
                    <div className="flex items-start gap-1.5">
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground">
                        {ann.index}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-2xs font-medium text-foreground">
                          {formatTargetHeading(ann.target)}
                        </div>
                        <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
                          {ann.note}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Edit annotation ${ann.index}`}
                          onClick={() =>
                            setDraft({ editingId: ann.id, target: ann.target, note: ann.note })
                          }
                        >
                          <Pencil />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Delete annotation ${ann.index}`}
                          onClick={() => updateAnnotations(removeVisualAnnotation(annotations, ann.id))}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="border-t border-hairline p-2">
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="visual-annotator-emit"
              disabled={annotations.length === 0 || emitting}
              onClick={() => void handleEmit()}
              className="w-full"
            >
              <Send />
              <span>{emitting ? "Inserting…" : emitLabel}</span>
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
