import { useCallback, useMemo, useRef, useState } from "react";
import { AlertTriangle, Maximize2, Moon, Sun, ZoomIn, ZoomOut } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  parseExcalidrawDocument,
  type ExcalidrawArrowheadGeometry,
  type ExcalidrawRenderNode,
  type ExcalidrawScene,
} from "@/lib/excalidraw";
import { WithTooltip } from "@/components/ui/tooltip";

type CanvasThemeMode = "diagram" | "light" | "dark";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function ArrowheadShape({
  head,
  stroke,
  strokeWidth,
}: {
  head?: ExcalidrawArrowheadGeometry;
  stroke: string;
  strokeWidth: number;
}) {
  if (!head) return null;
  if (head.kind === "circle") {
    return (
      <circle
        cx={head.cx}
        cy={head.cy}
        r={head.r}
        fill={stroke}
        stroke="none"
      />
    );
  }
  return (
    <path
      d={head.d}
      fill={head.filled ? stroke : "none"}
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function SceneNode({ node }: { node: ExcalidrawRenderNode }) {
  const opacity = node.opacity < 1 ? node.opacity : undefined;

  switch (node.kind) {
    case "rectangle":
      return (
        <rect
          x={node.x}
          y={node.y}
          width={node.width}
          height={node.height}
          rx={node.rx}
          ry={node.rx}
          fill={node.fill}
          fillOpacity={node.fill !== "none" ? node.fillOpacity : undefined}
          stroke={node.stroke}
          strokeWidth={node.strokeWidth}
          strokeDasharray={node.strokeDasharray}
          opacity={opacity}
          transform={node.transform}
        />
      );
    case "ellipse":
      return (
        <ellipse
          cx={node.cx}
          cy={node.cy}
          rx={node.rx}
          ry={node.ry}
          fill={node.fill}
          fillOpacity={node.fill !== "none" ? node.fillOpacity : undefined}
          stroke={node.stroke}
          strokeWidth={node.strokeWidth}
          strokeDasharray={node.strokeDasharray}
          opacity={opacity}
          transform={node.transform}
        />
      );
    case "diamond":
      return (
        <polygon
          points={node.points}
          fill={node.fill}
          fillOpacity={node.fill !== "none" ? node.fillOpacity : undefined}
          stroke={node.stroke}
          strokeWidth={node.strokeWidth}
          strokeLinejoin="round"
          strokeDasharray={node.strokeDasharray}
          opacity={opacity}
          transform={node.transform}
        />
      );
    case "line":
      return (
        <path
          d={node.d}
          fill={node.fill}
          fillOpacity={node.fill !== "none" ? node.fillOpacity : undefined}
          stroke={node.stroke}
          strokeWidth={node.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={node.strokeDasharray}
          opacity={opacity}
          transform={node.transform}
        />
      );
    case "arrow":
      return (
        <g opacity={opacity} transform={node.transform}>
          <path
            d={node.d}
            fill="none"
            stroke={node.stroke}
            strokeWidth={node.strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={node.strokeDasharray}
          />
          <ArrowheadShape
            head={node.startHead}
            stroke={node.stroke}
            strokeWidth={node.strokeWidth}
          />
          <ArrowheadShape
            head={node.endHead}
            stroke={node.stroke}
            strokeWidth={node.strokeWidth}
          />
        </g>
      );
    case "freedraw":
      return (
        <path
          d={node.d}
          fill="none"
          stroke={node.stroke}
          strokeWidth={node.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={opacity}
          transform={node.transform}
        />
      );
    case "text":
      return (
        <text
          x={node.x}
          y={node.y}
          fill={node.fill}
          fontSize={node.fontSize}
          fontFamily={node.fontFamily}
          textAnchor={node.textAnchor}
          opacity={opacity}
          transform={node.transform}
          style={{ whiteSpace: "pre" }}
        >
          {node.lines.map((line, i) => (
            <tspan key={i} x={node.x} y={node.y + i * node.lineHeightPx}>
              {line || " "}
            </tspan>
          ))}
        </text>
      );
    case "frame":
      return (
        <g opacity={opacity} transform={node.transform}>
          <text
            x={node.x}
            y={node.y - 6}
            fill={node.stroke}
            fontSize={12}
            fontFamily="ui-sans-serif, system-ui, sans-serif"
          >
            {node.name}
          </text>
          <rect
            x={node.x}
            y={node.y}
            width={node.width}
            height={node.height}
            rx={6}
            fill="none"
            stroke={node.stroke}
            strokeWidth={1.5}
            strokeDasharray="6 4"
          />
        </g>
      );
    case "image":
      if (node.safe && node.href) {
        return (
          <image
            x={node.x}
            y={node.y}
            width={node.width}
            height={node.height}
            href={node.href}
            preserveAspectRatio="xMidYMid meet"
            opacity={opacity}
            transform={node.transform}
          />
        );
      }
      return (
        <rect
          x={node.x}
          y={node.y}
          width={node.width}
          height={node.height}
          rx={4}
          fill="none"
          stroke="#9ca3af"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          opacity={opacity}
          transform={node.transform}
        />
      );
  }
}

function ExcalidrawSvg({
  scene,
  title,
  background,
  invertForDark,
  fit,
  zoom,
}: {
  scene: ExcalidrawScene;
  title?: string;
  background: string;
  invertForDark: boolean;
  fit: boolean;
  zoom: number;
}) {
  const { x, y, width, height } = scene.viewBox;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`${x} ${y} ${width} ${height}`}
      role="img"
      aria-label={title ? `${title} diagram` : "Excalidraw diagram"}
      data-testid="excalidraw-svg"
      width={fit ? undefined : Math.round(width * zoom)}
      height={fit ? undefined : Math.round(height * zoom)}
      className={cn(
        "block select-none",
        fit ? "h-full w-full max-h-full max-w-full" : "shrink-0",
      )}
      style={{
        backgroundColor: background,
        filter: invertForDark ? "invert(0.92) hue-rotate(180deg)" : undefined,
      }}
    >
      {scene.nodes.map((node) => (
        <SceneNode key={node.id} node={node} />
      ))}
    </svg>
  );
}

/**
 * Lightweight, read-only `.excalidraw` SVG preview with zoom, pan/scroll,
 * background/theme toggle, element summary, compact thumbnail mode, and
 * graceful error handling. Zero heavy runtime dependencies.
 */
export function ExcalidrawPreview({
  content,
  title,
  thumbnail = false,
  className,
}: {
  content: string;
  title?: string;
  thumbnail?: boolean;
  className?: string;
}) {
  const parsed = useMemo(() => parseExcalidrawDocument(content), [content]);
  const [fitMode, setFitMode] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [themeMode, setThemeMode] = useState<CanvasThemeMode>("diagram");
  const [panning, setPanning] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragOriginRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number } | null>(null);

  const zoomOut = useCallback(() => {
    setFitMode(false);
    setZoom((prev) => Math.max(MIN_ZOOM, Math.round((prev - ZOOM_STEP) * 100) / 100));
  }, []);

  const zoomIn = useCallback(() => {
    setFitMode(false);
    setZoom((prev) => Math.min(MAX_ZOOM, Math.round((prev + ZOOM_STEP) * 100) / 100));
  }, []);

  const zoom100 = useCallback(() => {
    setFitMode(false);
    setZoom(1);
  }, []);

  const zoomFit = useCallback(() => {
    setFitMode(true);
    setZoom(1);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemeMode((prev) =>
      prev === "diagram" ? "light" : prev === "light" ? "dark" : "diagram",
    );
  }, []);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (fitMode || event.button !== 0) return;
    const el = viewportRef.current;
    if (!el) return;
    dragOriginRef.current = {
      x: event.clientX,
      y: event.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
    };
    setPanning(true);
  }, [fitMode]);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    const el = viewportRef.current;
    if (!origin || !el) return;
    el.scrollLeft = origin.scrollLeft - (event.clientX - origin.x);
    el.scrollTop = origin.scrollTop - (event.clientY - origin.y);
  }, []);

  const onPointerEnd = useCallback(() => {
    dragOriginRef.current = null;
    setPanning(false);
  }, []);

  if (!parsed.ok) {
    if (thumbnail) {
      return (
        <div
          data-testid="excalidraw-thumbnail-error"
          className={cn(
            "flex h-full w-full flex-col items-center justify-center gap-1 bg-well p-2 text-center text-muted-foreground",
            className,
          )}
        >
          <AlertTriangle className="size-4 text-warning" />
          <span className="text-3xs">Invalid diagram</span>
        </div>
      );
    }
    return (
      <div
        role="alert"
        data-testid="excalidraw-error"
        className={cn(
          "flex h-full w-full flex-col items-center justify-center gap-2 bg-well p-6 text-center",
          className,
        )}
      >
        <AlertTriangle className="size-5 text-destructive" />
        <p className="text-xs font-medium text-foreground">Could not render Excalidraw diagram</p>
        <p className="max-w-md text-xs text-muted-foreground">{parsed.error}</p>
      </div>
    );
  }

  const { scene } = parsed;

  if (thumbnail) {
    if (scene.isEmpty) {
      return (
        <div
          data-testid="excalidraw-thumbnail-empty"
          className={cn(
            "flex h-full w-full items-center justify-center bg-well text-2xs text-faint",
            className,
          )}
        >
          Empty diagram
        </div>
      );
    }
    return (
      <div
        data-testid="excalidraw-thumbnail"
        className={cn("flex h-full w-full items-center justify-center overflow-hidden p-1.5", className)}
        style={{ backgroundColor: scene.backgroundColor === "transparent" ? "#ffffff" : scene.backgroundColor }}
      >
        <ExcalidrawSvg
          scene={scene}
          title={title}
          background="transparent"
          invertForDark={false}
          fit
          zoom={1}
        />
      </div>
    );
  }

  const resolvedBackground =
    themeMode === "light"
      ? "#ffffff"
      : themeMode === "dark"
        ? "#18181b"
        : scene.backgroundColor === "transparent"
          ? "#ffffff"
          : scene.backgroundColor;

  const themeLabel =
    themeMode === "diagram" ? "Canvas" : themeMode === "light" ? "Light" : "Dark";

  return (
    <div
      data-testid="excalidraw-preview"
      className={cn("flex h-full min-h-0 w-full flex-col bg-background", className)}
    >
      <div
        data-testid="excalidraw-toolbar"
        className="flex h-9 shrink-0 items-center gap-1.5 border-b border-hairline bg-card px-2.5 text-xs"
      >
        <span
          data-testid="excalidraw-element-count"
          className="text-2xs text-muted-foreground tabular-nums"
        >
          {scene.elementCount} {scene.elementCount === 1 ? "element" : "elements"}
        </span>

        <div className="ml-auto flex items-center gap-1">
          <WithTooltip label="Zoom out">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Zoom out"
              onClick={zoomOut}
              disabled={!fitMode && zoom <= MIN_ZOOM}
              data-testid="excalidraw-zoom-out"
            >
              <ZoomOut aria-hidden className="size-3.5" />
            </Button>
          </WithTooltip>
          <span
            data-testid="excalidraw-zoom-level"
            className="min-w-10 text-center font-mono text-2xs text-muted-foreground tabular-nums"
          >
            {fitMode ? "Fit" : `${Math.round(zoom * 100)}%`}
          </span>
          <WithTooltip label="Zoom in">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Zoom in"
              onClick={zoomIn}
              disabled={!fitMode && zoom >= MAX_ZOOM}
              data-testid="excalidraw-zoom-in"
            >
              <ZoomIn aria-hidden className="size-3.5" />
            </Button>
          </WithTooltip>
          <Button
            type="button"
            variant={fitMode ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={fitMode}
            onClick={zoomFit}
            data-testid="excalidraw-zoom-fit"
          >
            <Maximize2 aria-hidden className="size-3" />
            Fit
          </Button>
          <Button
            type="button"
            variant={!fitMode && zoom === 1 ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={!fitMode && zoom === 1}
            onClick={zoom100}
            data-testid="excalidraw-zoom-100"
          >
            100%
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={cycleTheme}
            aria-label={`Background: ${themeLabel}`}
            title="Toggle canvas background"
            data-testid="excalidraw-theme-toggle"
          >
            {themeMode === "dark" ? (
              <Moon aria-hidden className="size-3" />
            ) : (
              <Sun aria-hidden className="size-3" />
            )}
            {themeLabel}
          </Button>
        </div>
      </div>

      {scene.isEmpty ? (
        <div
          data-testid="excalidraw-empty"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 bg-well p-6 text-center"
        >
          <p className="text-xs font-medium text-foreground">Empty Excalidraw diagram</p>
          <p className="text-xs text-muted-foreground">
            This file contains no visible elements.
          </p>
        </div>
      ) : (
        <div
          ref={viewportRef}
          data-testid="excalidraw-viewport"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onPointerLeave={onPointerEnd}
          className={cn(
            "min-h-0 flex-1 overflow-auto scrollbar-thin p-4",
            fitMode ? "flex cursor-default items-center justify-center" : panning ? "block cursor-grabbing" : "block cursor-grab",
          )}
          style={{ backgroundColor: resolvedBackground }}
        >
          <ExcalidrawSvg
            scene={scene}
            title={title}
            background="transparent"
            invertForDark={themeMode === "dark"}
            fit={fitMode}
            zoom={zoom}
          />
        </div>
      )}
    </div>
  );
}
