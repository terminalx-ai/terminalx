import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { Check, Copy, Crosshair, Layers, Palette, Pencil, RotateCcw, Send, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";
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
import { copyText } from "@/lib/clipboard";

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
  /** Optional callback to read computed CSS styles for a clicked selector (BrowserView Inspect mode). */
  onReadStyles?: (selector: string) => Promise<Record<string, string> | null>;
  /** Optional callback to preview live CSS style tweaks for a selector (empty value reverts). */
  onPreviewStyle?: (selector: string, styles: Record<string, string>) => Promise<void> | void;
  /** Compact stacked layout for narrow side panes. */
  compact?: boolean;
  className?: string;
}

const STYLE_TWEAK_PROPS = [
  "padding",
  "margin",
  "gap",
  "fontSize",
  "color",
  "backgroundColor",
  "display",
] as const;

function buildStyleDiffBlock(
  selector: string,
  initial: Record<string, string>,
  edited: Record<string, string>,
): string {
  const changes: string[] = [];
  for (const prop of STYLE_TWEAK_PROPS) {
    const oldVal = initial[prop];
    const newVal = edited[prop];
    if (oldVal !== undefined && newVal !== undefined && oldVal !== newVal) {
      changes.push(`  ${prop}: ${oldVal} -> ${newVal};`);
    }
  }
  if (changes.length === 0) return "";
  return `${selector} {\n${changes.join("\n")}\n}`;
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

function formatDimensions(rect: ElementAnnotationTarget["rect"]): string | null {
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (w <= 0 && h <= 0) return null;
  return `${w}×${h}`;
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
  onReadStyles,
  onPreviewStyle,
  compact = false,
  className,
}: VisualAnnotatorOverlayProps) {
  const reducedMotion = useReducedMotion();
  const [internalAnnotations, setInternalAnnotations] = useState<VisualElementAnnotation[]>([]);
  const annotations = controlledAnnotations ?? internalAnnotations;

  const [hoveredTarget, setHoveredTarget] = useState<ElementAnnotationTarget | null>(null);
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  const [draft, setDraft] = useState<PendingDraft | null>(null);
  const [initialStyles, setInitialStyles] = useState<Record<string, string>>({});
  const [editedStyles, setEditedStyles] = useState<Record<string, string>>({});
  const [stylesLoading, setStylesLoading] = useState(false);
  const [emitting, setEmitting] = useState(false);
  const [copiedHeading, setCopiedHeading] = useState(false);

  const overlayRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const hoverReqIdRef = useRef(0);
  const clickReqIdRef = useRef(0);
  const styleReqIdRef = useRef(0);
  const hoverTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;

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
      hoverReqIdRef.current += 1;
      clickReqIdRef.current += 1;
      if (hoverTimerRef.current != null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      setHoveredTarget(null);
      setFocusedAnnotationId(null);
      setDraft(null);
    }
  }, [active]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hoverReqIdRef.current += 1;
      clickReqIdRef.current += 1;
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      if (hoverTimerRef.current != null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (draft) {
      requestAnimationFrame(() => noteInputRef.current?.focus());
    }
  }, [draft?.editingId, draft?.target.selector]);

  useEffect(() => {
    const selector = draft?.target.selector;
    const reqId = ++styleReqIdRef.current;
    if (!selector || !onReadStyles || !onPreviewStyle) {
      setInitialStyles({});
      setEditedStyles({});
      setStylesLoading(false);
      return;
    }
    setStylesLoading(true);
    void onReadStyles(selector)
      .then((styles) => {
        if (!mountedRef.current || styleReqIdRef.current !== reqId) return;
        const normalized: Record<string, string> = {};
        if (styles) {
          for (const prop of STYLE_TWEAK_PROPS) {
            if (typeof styles[prop] === "string") normalized[prop] = styles[prop];
          }
        }
        setInitialStyles(normalized);
        setEditedStyles(normalized);
      })
      .catch(() => {
        if (!mountedRef.current || styleReqIdRef.current !== reqId) return;
        setInitialStyles({});
        setEditedStyles({});
      })
      .finally(() => {
        if (mountedRef.current && styleReqIdRef.current === reqId) {
          setStylesLoading(false);
        }
      });
  }, [draft?.target.selector, onPreviewStyle, onReadStyles]);

  const handleEmit = useCallback(async () => {
    if (annotations.length === 0 || emitting) return;
    const block = formatElementAnnotationForPrompt(annotations, { pageUrl });
    if (!block) return;
    setEmitting(true);
    try {
      await onEmitToPrompt(block, annotations);
    } finally {
      setEmitting(false);
    }
  }, [annotations, emitting, onEmitToPrompt, pageUrl]);

  useEffect(() => {
    if (!active) return;
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        clickReqIdRef.current += 1;
        if (draft) {
          setDraft(null);
        } else {
          onClose?.();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !draft && annotations.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        void handleEmit();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onWindowKeyDown, { capture: true });
  }, [active, annotations.length, draft, handleEmit, onClose]);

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
    const { clientX, clientY } = e;
    const run = () => {
      const reqId = ++hoverReqIdRef.current;
      void inspectAt(clientX, clientY).then((target) => {
        if (mountedRef.current && activeRef.current && hoverReqIdRef.current === reqId) {
          setHoveredTarget(target);
        }
      });
    };
    if (!inspectPoint) {
      run();
      return;
    }
    if (hoverTimerRef.current != null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      run();
    }, 90);
  };

  const handleStageMouseLeave = () => {
    if (hoverTimerRef.current != null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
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
    const reqId = ++clickReqIdRef.current;
    void inspectAt(clientX, clientY).then((target) => {
      if (!mountedRef.current || !activeRef.current || clickReqIdRef.current !== reqId) return;
      if (!target) return;
      setHoveredTarget(target);
      setFocusedAnnotationId(null);
      setDraft({ editingId: null, target, note: "" });
    });
  };

  const styleDiffBlock = useMemo(
    () => (draft ? buildStyleDiffBlock(draft.target.selector, initialStyles, editedStyles) : ""),
    [draft, initialStyles, editedStyles],
  );

  const handleStyleChange = (prop: string, value: string) => {
    if (!draft) return;
    setEditedStyles((prev) => ({ ...prev, [prop]: value }));
    void onPreviewStyle?.(draft.target.selector, { [prop]: value });
  };

  const handleResetStyles = () => {
    if (!draft) return;
    const revert: Record<string, string> = {};
    for (const prop of STYLE_TWEAK_PROPS) {
      if (editedStyles[prop] !== initialStyles[prop]) {
        revert[prop] = "";
      }
    }
    if (Object.keys(revert).length > 0) {
      void onPreviewStyle?.(draft.target.selector, revert);
    }
    setEditedStyles(initialStyles);
  };

  const saveDraft = () => {
    if (!draft) return;
    const trimmed = draft.note.trim();
    if (!trimmed && !styleDiffBlock) return;
    const combinedNote =
      trimmed && styleDiffBlock
        ? `${trimmed}\n\n${styleDiffBlock}`
        : trimmed || styleDiffBlock;
    if (draft.editingId) {
      updateAnnotations(updateVisualAnnotationNote(annotations, draft.editingId, combinedNote));
    } else {
      updateAnnotations(createVisualAnnotation(annotations, draft.target, combinedNote));
    }
    setDraft(null);
  };

  const handleNoteKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      saveDraft();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
    }
  };

  const copyHeading = async (text: string) => {
    try {
      await copyText(text);
      setCopiedHeading(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedHeading(false), 1400);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const focusedAnnotation = useMemo(
    () => (focusedAnnotationId ? annotations.find((a) => a.id === focusedAnnotationId) ?? null : null),
    [annotations, focusedAnnotationId],
  );

  if (!active) return null;

  const activeHighlight = draft?.target ?? focusedAnnotation?.target ?? hoveredTarget;
  const highlightBox = activeHighlight ? toStageRelativeRect(activeHighlight.rect) : null;
  const activeHeading = activeHighlight ? formatTargetHeading(activeHighlight) : null;
  const activeDimensions = activeHighlight ? formatDimensions(activeHighlight.rect) : null;
  const placeTagBelow = highlightBox ? highlightBox.y < 28 : false;

  const draftIndex = draft?.editingId
    ? annotations.find((a) => a.id === draft.editingId)?.index ?? annotations.length
    : annotations.length + 1;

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
        "absolute inset-0 z-30 flex flex-col bg-background/15",
        className,
      )}
    >
      {/* Toolbar. It lies on the live page, whose colours are not the app's: it needs a ground of its own. */}
      <div data-testid="visual-annotator-toolbar" className="flex h-9 shrink-0 items-center gap-2 bg-background/95 px-2.5 backdrop-blur-sm">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-body font-medium text-foreground">
          <span className="flex size-5 items-center justify-center rounded-md bg-accent/15 text-accent">
            <Crosshair aria-hidden className="size-3.5" />
          </span>
          <span>Inspect and annotate</span>
        </span>
        <span aria-hidden className="h-3.5 w-px shrink-0 bg-hairline-strong" />
        {activeHeading ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              data-testid="visual-annotator-hovered-badge"
              className="tx-quiet max-w-72 truncate rounded-md px-1.5 py-0.5 font-mono text-support font-medium text-foreground"
              title={activeHeading}
            >
              {activeHeading}
            </span>
            {activeDimensions && (
              <span className="hidden shrink-0 rounded bg-veil px-1.5 py-0.5 font-mono text-support tabular-nums text-muted-foreground @[540px]:inline">
                {activeDimensions}
              </span>
            )}
          </div>
        ) : (
          <span className="min-w-0 truncate text-support text-muted-foreground">
            Hover and click any element to inspect its React component &amp; source line
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <span className="hidden items-center gap-1 text-support text-faint @[460px]:inline-flex">
            <kbd className="rounded border border-hairline bg-well px-1 py-0.5 font-mono text-support text-muted-foreground">
              Esc
            </kbd>
            <span>{draft ? "cancel" : "exit"}</span>
          </span>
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
          {/* Highlight box for hovered, focused, or selected element */}
          {highlightBox && activeHighlight && (
            <div
              data-testid="visual-annotator-highlight"
              style={{
                left: `${highlightBox.x}px`,
                top: `${highlightBox.y}px`,
                width: `${Math.max(4, highlightBox.width)}px`,
                height: `${Math.max(4, highlightBox.height)}px`,
              }}
              className={cn(
                "pointer-events-none absolute rounded-xs border-2 border-accent bg-accent/10 ring-1 ring-background/80 shadow-surface",
                !reducedMotion && "transition-[left,top,width,height] duration-75",
              )}
            >
              <div
                data-testid="visual-annotator-floating-tag"
                className={cn(
                  "absolute left-0 flex max-w-80 items-center gap-1.5 rounded-md bg-accent px-1.5 py-0.5 font-mono text-support font-medium text-accent-foreground shadow-card ring-1 ring-background/70",
                  placeTagBelow ? "top-full mt-1" : "-top-6",
                )}
              >
                <span className="truncate">{activeHeading}</span>
                {activeDimensions && (
                  <span className="shrink-0 opacity-80 tabular-nums text-support">
                    {activeDimensions}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Subtle outline for saved annotations not currently hovered */}
          {annotations.map((ann) => {
            const isHighlighted =
              draft?.editingId === ann.id || focusedAnnotationId === ann.id;
            const box = toStageRelativeRect(ann.target.rect);
            const stageW = stageRef.current?.clientWidth ?? 0;
            const stageH = stageRef.current?.clientHeight ?? 0;
            const pinX = stageW > 24 ? Math.max(12, Math.min(stageW - 12, box.x)) : box.x;
            const pinY = stageH > 24 ? Math.max(12, Math.min(stageH - 12, box.y)) : box.y;
            return (
              <div key={ann.id}>
                {!isHighlighted && (
                  <div
                    aria-hidden
                    style={{
                      left: `${box.x}px`,
                      top: `${box.y}px`,
                      width: `${Math.max(4, box.width)}px`,
                      height: `${Math.max(4, box.height)}px`,
                    }}
                    className="pointer-events-none absolute rounded-xs border border-dashed border-primary/55 bg-primary/5"
                  />
                )}
                <button
                  type="button"
                  data-testid={`visual-annotator-pin-${ann.index}`}
                  aria-label={`Inspect annotation ${ann.index}: ${formatTargetHeading(ann.target)}`}
                  style={{ left: `${pinX}px`, top: `${pinY}px` }}
                  onMouseEnter={() => setFocusedAnnotationId(ann.id)}
                  onMouseLeave={() =>
                    setFocusedAnnotationId((cur) => (cur === ann.id ? null : cur))
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    setDraft({ editingId: ann.id, target: ann.target, note: ann.note });
                  }}
                  className={cn(
                    "absolute -translate-x-1/2 -translate-y-1/2 flex size-5 items-center justify-center rounded-full font-mono text-support font-semibold tabular-nums shadow-card ring-2 ring-background outline-none focus-visible:ring-accent",
                    !reducedMotion && "transition-transform duration-100 hover:scale-110",
                    isHighlighted
                      ? "z-10 scale-110 bg-accent text-accent-foreground"
                      : "bg-primary text-primary-foreground",
                  )}
                >
                  {ann.index}
                </button>
              </div>
            );
          })}

          {/* Inline note editor popover when an element is selected */}
          {draft && (
            <div
              data-testid="visual-annotator-editor"
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-3 left-3 right-3 z-20 mx-auto max-w-md rounded-xl border border-hairline-strong bg-popover/95 p-3 shadow-card backdrop-blur-sm"
            >
              <div className="mb-2 flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-accent font-mono text-support font-semibold tabular-nums text-accent-foreground">
                    {draftIndex}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <div
                        data-testid="visual-annotator-editor-heading"
                        className="truncate font-mono text-code font-medium text-foreground"
                        title={formatTargetHeading(draft.target)}
                      >
                        {formatTargetHeading(draft.target)}
                      </div>
                      <button
                        type="button"
                        aria-label="Copy component location"
                        onClick={() => void copyHeading(formatTargetHeading(draft.target))}
                        className="shrink-0 rounded p-0.5 text-faint transition-colors hover:bg-veil-raised hover:text-foreground"
                      >
                        {copiedHeading ? (
                          <Check className="size-3 text-success" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                      </button>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-support text-muted-foreground">
                      <span className="max-w-full truncate rounded bg-well px-1 py-0.5 text-support">
                        {draft.target.selector}
                      </span>
                      {draft.target.ariaRole && (
                        <span className="truncate text-support text-faint">
                          {draft.target.ariaRole}
                          {draft.target.ariaName ? ` "${draft.target.ariaName}"` : ""}
                        </span>
                      )}
                    </div>
                    {draft.target.ownerStack.length > 1 && (
                      <div className="mt-1 flex items-center gap-1 text-support text-faint">
                        <Layers aria-hidden className="size-3 shrink-0" />
                        <span
                          data-testid="visual-annotator-owner-stack"
                          className="truncate font-mono text-support"
                        >
                          {draft.target.ownerStack
                            .slice()
                            .reverse()
                            .map((f) => f.name)
                            .join(" > ")}
                        </span>
                      </div>
                    )}
                  </div>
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
                aria-label="Annotation note"
                rows={2}
                value={draft.note}
                onChange={(e) => setDraft((cur) => (cur ? { ...cur, note: e.target.value } : null))}
                onKeyDown={handleNoteKeyDown}
                placeholder="Describe the change you want on this component…"
                className="w-full resize-none rounded-lg border border-hairline-strong bg-composer px-2.5 py-2 text-body text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
              />
              {onReadStyles && onPreviewStyle && (
                <div
                  data-testid="visual-annotator-style-tweaks"
                  className="tx-quiet mt-2 rounded-lg p-2"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1 text-support font-medium text-foreground">
                      <Palette className="size-3 text-muted-foreground" aria-hidden />
                      <span>Style tweaks</span>
                    </span>
                    <button
                      type="button"
                      data-testid="visual-annotator-style-reset"
                      disabled={!styleDiffBlock}
                      onClick={handleResetStyles}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-support font-medium text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground disabled:opacity-40"
                    >
                      <RotateCcw className="size-2.5" aria-hidden />
                      <span>Reset</span>
                    </button>
                  </div>
                  {stylesLoading ? (
                    <div className="text-support text-muted-foreground">Reading computed styles…</div>
                  ) : (
                    <div className="grid grid-cols-2 gap-1.5">
                      {STYLE_TWEAK_PROPS.map((prop) => (
                        <label key={prop} className="flex items-center gap-1.5 text-support">
                          <span className="w-20 shrink-0 truncate font-mono text-muted-foreground" title={prop}>
                            {prop}
                          </span>
                          <input
                            type="text"
                            aria-label={`Style ${prop}`}
                            data-testid={`visual-annotator-style-${prop}`}
                            value={editedStyles[prop] ?? ""}
                            onChange={(e) => handleStyleChange(prop, e.target.value)}
                            className="h-6 min-w-0 flex-1 rounded border border-hairline bg-card px-1.5 font-mono text-support text-foreground outline-none focus:border-ring"
                          />
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="hidden text-support text-faint @[460px]:inline">
                  Enter to save · Shift+Enter for newline
                </span>
                <div className="ml-auto flex items-center gap-1.5">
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
                    disabled={!draft.note.trim() && !styleDiffBlock}
                    onClick={saveDraft}
                  >
                    {draft.editingId ? "Update note" : "Add annotation"}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Annotations list & prompt injection footer */}
        <aside
          aria-label="Visual annotations"
          className={cn(
            "flex shrink-0 flex-col border-hairline bg-raised/95 backdrop-blur-sm",
            compact ? "max-h-56 border-t" : "w-76 border-l",
          )}
        >
          <div className="flex h-9 shrink-0 items-center justify-between px-3">
            <span className="flex items-center gap-1.5 text-body font-medium text-foreground">
              <span>Annotations</span>
              <span className="rounded-[8px] bg-well px-1.5 py-0.5 font-mono text-support tabular-nums text-muted-foreground">
                {annotations.length}
              </span>
            </span>
            {annotations.length > 0 && (
              <button
                type="button"
                data-testid="visual-annotator-clear-all"
                onClick={() => {
                  updateAnnotations([]);
                  setFocusedAnnotationId(null);
                  setDraft(null);
                }}
                className="text-support text-muted-foreground transition-colors hover:text-destructive"
              >
                Clear all
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2 scrollbar-thin">
            {annotations.length === 0 ? (
              <div className="tx-quiet flex flex-col items-center justify-center gap-1.5 rounded-lg px-3 py-5 text-center">
                <Crosshair aria-hidden className="size-4 text-faint" />
                <p className="text-support leading-relaxed text-muted-foreground">
                  Click an element in the preview to pin a React source annotation.
                </p>
              </div>
            ) : (
              <ul className="space-y-1.5">
                {annotations.map((ann) => {
                  const isFocused =
                    focusedAnnotationId === ann.id || draft?.editingId === ann.id;
                  return (
                    <li
                      key={ann.id}
                      data-testid={`visual-annotator-item-${ann.index}`}
                      onMouseEnter={() => setFocusedAnnotationId(ann.id)}
                      onMouseLeave={() =>
                        setFocusedAnnotationId((cur) => (cur === ann.id ? null : cur))
                      }
                      className={cn(
                        "group rounded-lg border p-2 text-body transition-colors",
                        isFocused
                          ? "border-accent/60 bg-selected"
                          : "border-hairline bg-card hover:border-hairline-strong",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className={cn(
                            "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full font-mono text-support font-semibold tabular-nums",
                            isFocused
                              ? "bg-accent text-accent-foreground"
                              : "bg-primary text-primary-foreground",
                          )}
                        >
                          {ann.index}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div
                            className="truncate font-mono text-support font-medium text-foreground"
                            title={formatTargetHeading(ann.target)}
                          >
                            {formatTargetHeading(ann.target)}
                          </div>
                          <p className="mt-1 whitespace-pre-wrap break-words text-support leading-relaxed text-muted-foreground">
                            {ann.note}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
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
                            onClick={() => {
                              updateAnnotations(removeVisualAnnotation(annotations, ann.id));
                              if (draft?.editingId === ann.id) setDraft(null);
                              if (focusedAnnotationId === ann.id) setFocusedAnnotationId(null);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="shrink-0 space-y-1.5 bg-background/60 p-2">
            {pageUrl && (
              <div className="truncate font-mono text-support text-faint" title={pageUrl}>
                Target: {pageUrl}
              </div>
            )}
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
