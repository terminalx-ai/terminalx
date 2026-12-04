import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, Crosshair, Send, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import {
  addRegionAnnotation,
  deleteRegionAnnotation,
  formatImageAnnotationsPrompt,
  formatRegionCoordinates,
  injectImageAnnotationsIntoComposer,
  isValidRegionRect,
  moveRegionAnnotation,
  normalizeRectFromPoints,
  pixelToNormalizedPoint,
  updateRegionAnnotation,
  type ImageRegionAnnotation,
  type NormalizedPoint,
  type NormalizedRect,
} from "@/lib/imageAnnotations";

export interface ImageRegionAnnotatorProps {
  /** Image source URL (data URL, blob URL, or asset path). */
  src: string;
  /** Accessible alt text for the image. */
  alt?: string;
  /** Identifier used when serializing prompt context. */
  imageId?: string;
  /** Optional display label (e.g. filename or screenshot title). */
  imageLabel?: string;
  /** Known natural image dimensions for optional pixel coordinate readout. */
  naturalWidth?: number;
  naturalHeight?: number;
  /** Controlled annotation list (omit for uncontrolled mode). */
  annotations?: readonly ImageRegionAnnotation[];
  /** Initial annotations for uncontrolled mode. */
  initialAnnotations?: readonly ImageRegionAnnotation[];
  onChange?: (next: ImageRegionAnnotation[]) => void;
  /** Active chat tab id for direct composer draft injection. */
  reviewTabId?: string | null;
  /** Callback invoked when the user sends serialized annotations to chat. */
  onSendToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
  className?: string;
}

/**
 * Interactive screenshot/image region annotator using normalized (0..1)
 * coordinates so callout boxes and numbered pins scale cleanly across DPI and
 * zoom levels. Supports click-drag region creation, per-region notes/labels,
 * pin deletion/reordering, and structured prompt serialization.
 */
export function ImageRegionAnnotator({
  src,
  alt = "Annotated image",
  imageId = "screenshot",
  imageLabel,
  naturalWidth: propNaturalWidth,
  naturalHeight: propNaturalHeight,
  annotations: controlledAnnotations,
  initialAnnotations = [],
  onChange,
  reviewTabId,
  onSendToChat,
  className,
}: ImageRegionAnnotatorProps) {
  const [internalAnnotations, setInternalAnnotations] = useState<ImageRegionAnnotation[]>(() => [
    ...initialAnnotations,
  ]);
  const annotations = controlledAnnotations ?? internalAnnotations;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragStart, setDragStart] = useState<NormalizedPoint | null>(null);
  const [dragCurrent, setDragCurrent] = useState<NormalizedPoint | null>(null);
  const [measuredSize, setMeasuredSize] = useState<{ width: number; height: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [sendNotice, setSendNotice] = useState<string | null>(null);

  const overlayRef = useRef<HTMLDivElement>(null);
  const noteInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

  const naturalWidth = propNaturalWidth ?? measuredSize?.width;
  const naturalHeight = propNaturalHeight ?? measuredSize?.height;
  const naturalSize =
    naturalWidth && naturalHeight ? { width: naturalWidth, height: naturalHeight } : undefined;

  const commit = useCallback(
    (next: ImageRegionAnnotation[]) => {
      if (controlledAnnotations === undefined) {
        setInternalAnnotations(next);
      }
      onChange?.(next);
    },
    [controlledAnnotations, onChange],
  );

  const draftRect: NormalizedRect | null =
    dragStart && dragCurrent ? normalizeRectFromPoints(dragStart, dragCurrent) : null;

  const getOverlayPoint = (clientX: number, clientY: number): NormalizedPoint | null => {
    const el = overlayRef.current;
    if (!el) return null;
    const bounds = el.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    return pixelToNormalizedPoint(clientX, clientY, bounds);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Do not start a new region drag when clicking an existing badge button.
    if ((e.target as HTMLElement)?.closest?.("[data-region-pin]")) return;
    const pt = getOverlayPoint(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    setDragStart(pt);
    setDragCurrent(pt);
    setSendNotice(null);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    const pt = getOverlayPoint(e.clientX, e.clientY);
    if (!pt) return;
    setDragCurrent(pt);
  };

  const finishDrag = useCallback(
    (endPoint?: NormalizedPoint | null) => {
      if (!dragStart) return;
      const finalEnd = endPoint ?? dragCurrent ?? dragStart;
      const rect = normalizeRectFromPoints(dragStart, finalEnd);
      setDragStart(null);
      setDragCurrent(null);

      if (!isValidRegionRect(rect)) return;

      const next = addRegionAnnotation(annotations, { rect, note: "" });
      const created = next[next.length - 1];
      commit(next);
      if (created) {
        setSelectedId(created.id);
        requestAnimationFrame(() => {
          noteInputRefs.current.get(created.id)?.focus();
        });
      }
    },
    [dragStart, dragCurrent, annotations, commit],
  );

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    const pt = getOverlayPoint(e.clientX, e.clientY);
    finishDrag(pt);
  };

  // Handle pointer release outside the overlay bounds.
  useEffect(() => {
    if (!dragStart) return;
    const onWindowUp = () => finishDrag();
    window.addEventListener("pointerup", onWindowUp);
    window.addEventListener("mouseup", onWindowUp);
    return () => {
      window.removeEventListener("pointerup", onWindowUp);
      window.removeEventListener("mouseup", onWindowUp);
    };
  }, [dragStart, finishDrag]);

  const doc = {
    imageId,
    imageLabel,
    naturalWidth,
    naturalHeight,
    annotations,
  };

  const handleSendToChat = () => {
    const prompt = formatImageAnnotationsPrompt(doc);
    if (!prompt) return;
    if (onSendToChat) {
      onSendToChat(prompt, annotations);
    } else if (reviewTabId) {
      injectImageAnnotationsIntoComposer(reviewTabId, doc);
    }
    setSendNotice(
      `Sent ${annotations.length} image ${annotations.length === 1 ? "annotation" : "annotations"} to chat.`,
    );
  };

  const handleCopyPrompt = () => {
    const prompt = formatImageAnnotationsPrompt(doc);
    if (!prompt) return;
    void copyText(prompt)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <div
      data-testid="image-region-annotator"
      className={cn("flex flex-col gap-3 rounded-lg border border-hairline bg-background p-3", className)}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Crosshair aria-hidden className="size-3.5 shrink-0 text-accent" />
        <span className="font-medium text-foreground">
          {imageLabel || imageId}
        </span>
        <span className="text-2xs text-muted-foreground">
          Click and drag on the image to highlight numbered regions
        </span>
        {annotations.length > 0 && (
          <span className="ml-auto rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
            {annotations.length} {annotations.length === 1 ? "region" : "regions"}
          </span>
        )}
      </div>

      {/* Interactive image + SVG/HTML normalized overlay */}
      <div
        ref={overlayRef}
        data-testid="image-region-overlay"
        role="application"
        aria-label={`Region annotation canvas for ${imageLabel || imageId}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onMouseDown={(e) => {
          // Fallback for environments firing mouse events without pointer events.
          if (dragStart || e.button !== 0) return;
          if ((e.target as HTMLElement)?.closest?.("[data-region-pin]")) return;
          const pt = getOverlayPoint(e.clientX, e.clientY);
          if (!pt) return;
          e.preventDefault();
          setDragStart(pt);
          setDragCurrent(pt);
          setSendNotice(null);
        }}
        onMouseMove={(e) => {
          if (!dragStart) return;
          const pt = getOverlayPoint(e.clientX, e.clientY);
          if (pt) setDragCurrent(pt);
        }}
        onMouseUp={(e) => {
          if (!dragStart) return;
          const pt = getOverlayPoint(e.clientX, e.clientY);
          finishDrag(pt);
        }}
        className="relative inline-block w-full cursor-crosshair select-none overflow-hidden rounded-md border border-hairline bg-well"
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setMeasuredSize({ width: img.naturalWidth, height: img.naturalHeight });
            }
          }}
          className="block h-auto w-full pointer-events-none select-none"
        />

        {/* SVG layer in normalized 0..1000 coordinates (scales crisply across DPI/zoom) */}
        <svg
          aria-hidden
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 size-full"
        >
          {annotations.map((ann) => {
            const isSelected = ann.id === selectedId;
            return (
              <rect
                key={ann.id}
                data-testid={`region-rect-${ann.index}`}
                x={ann.rect.x * 1000}
                y={ann.rect.y * 1000}
                width={ann.rect.width * 1000}
                height={ann.rect.height * 1000}
                fill={ann.color}
                fillOpacity={isSelected ? 0.22 : 0.12}
                stroke={ann.color}
                strokeWidth={isSelected ? 3 : 2}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
          {draftRect && isValidRegionRect(draftRect, 0.001) && (
            <rect
              data-testid="region-draft-rect"
              x={draftRect.x * 1000}
              y={draftRect.y * 1000}
              width={draftRect.width * 1000}
              height={draftRect.height * 1000}
              fill="#f59e0b"
              fillOpacity={0.16}
              stroke="#f59e0b"
              strokeWidth={2}
              strokeDasharray="6 4"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {/* HTML numbered callout pins positioned in % so badges stay crisp and undistorted */}
        {annotations.map((ann) => {
          const isSelected = ann.id === selectedId;
          return (
            <button
              key={ann.id}
              type="button"
              data-region-pin={ann.index}
              data-testid={`region-pin-${ann.index}`}
              aria-label={`Select region #${ann.index}${ann.label ? ` (${ann.label})` : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedId(ann.id);
                noteInputRefs.current.get(ann.id)?.focus();
              }}
              style={{
                left: `${ann.rect.x * 100}%`,
                top: `${ann.rect.y * 100}%`,
                backgroundColor: ann.color,
              }}
              className={cn(
                "absolute grid size-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full text-3xs font-bold text-white shadow-button transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isSelected ? "scale-115 ring-2 ring-white" : "hover:scale-110",
              )}
            >
              {ann.index}
            </button>
          );
        })}
      </div>

      {/* Annotation list & note editors */}
      {annotations.length > 0 && (
        <div className="space-y-2" data-testid="image-region-list">
          {annotations.map((ann, idx) => {
            const isSelected = ann.id === selectedId;
            return (
              <div
                key={ann.id}
                data-testid={`region-card-${ann.index}`}
                onClick={() => setSelectedId(ann.id)}
                className={cn(
                  "rounded-md border p-2 text-xs transition-colors",
                  isSelected
                    ? "border-accent/60 bg-selected/40"
                    : "border-hairline bg-well/50",
                )}
              >
                <div className="mb-1.5 flex items-center gap-1.5">
                  <span
                    style={{ backgroundColor: ann.color }}
                    className="grid size-5 shrink-0 place-items-center rounded-full text-3xs font-bold text-white"
                  >
                    {ann.index}
                  </span>
                  <input
                    type="text"
                    aria-label={`Label for region #${ann.index}`}
                    placeholder={`Region #${ann.index} label (optional)`}
                    value={ann.label ?? ""}
                    onChange={(e) =>
                      commit(updateRegionAnnotation(annotations, ann.id, { label: e.target.value }))
                    }
                    className="h-6 min-w-0 flex-1 rounded border border-hairline bg-background px-1.5 text-xs text-foreground placeholder:text-faint outline-none focus-visible:border-ring"
                  />
                  <span className="hidden shrink-0 font-mono text-2xs text-faint sm:inline">
                    {formatRegionCoordinates(ann.rect, naturalSize)}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move region #${ann.index} up`}
                      title="Move up"
                      disabled={idx === 0}
                      onClick={(e) => {
                        e.stopPropagation();
                        commit(moveRegionAnnotation(annotations, ann.id, "up"));
                      }}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move region #${ann.index} down`}
                      title="Move down"
                      disabled={idx === annotations.length - 1}
                      onClick={(e) => {
                        e.stopPropagation();
                        commit(moveRegionAnnotation(annotations, ann.id, "down"));
                      }}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete region #${ann.index}`}
                      title="Delete region"
                      onClick={(e) => {
                        e.stopPropagation();
                        commit(deleteRegionAnnotation(annotations, ann.id));
                        if (selectedId === ann.id) setSelectedId(null);
                      }}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
                <textarea
                  ref={(el) => {
                    if (el) noteInputRefs.current.set(ann.id, el);
                    else noteInputRefs.current.delete(ann.id);
                  }}
                  rows={2}
                  aria-label={`Note for region #${ann.index}`}
                  placeholder="Describe what to change or inspect in this region…"
                  value={ann.note}
                  onChange={(e) =>
                    commit(updateRegionAnnotation(annotations, ann.id, { note: e.target.value }))
                  }
                  className="w-full resize-y rounded border border-hairline bg-background px-2 py-1 text-xs text-foreground placeholder:text-faint outline-none focus-visible:border-ring"
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Action bar */}
      {annotations.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-2 text-xs">
          {sendNotice && (
            <span role="status" className="text-2xs text-muted-foreground">
              {sendNotice}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={handleCopyPrompt}>
              {copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy annotations"}
            </Button>
            {(onSendToChat || reviewTabId) && (
              <Button size="xs" variant="accent" onClick={handleSendToChat}>
                <Send />
                Send {annotations.length}{" "}
                {annotations.length === 1 ? "annotation" : "annotations"} to Chat
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
