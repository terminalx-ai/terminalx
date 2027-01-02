import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  FileCode2,
  Lock,
  RotateCw,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { isArtifactPreviewUrl } from "@/lib/remoteDevProxy";
import { copyText } from "@/lib/clipboard";

export interface ParsedArtifactUri {
  scheme: "artifact";
  artifactId: string;
  path: string;
  raw: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

/** Parse a valid `artifact://<artifactId>/<path>` URI into display segments. */
export function parseArtifactUri(url: string): ParsedArtifactUri | null {
  const trimmed = url.trim();
  // Unpaired surrogates cannot be encoded in a URI, and control characters have no place in an artifact address.
  if (!isArtifactPreviewUrl(trimmed) || CONTROL_CHARS_RE.test(trimmed) || /[\uD800-\uDFFF]/u.test(trimmed)) return null;
  const withoutScheme = trimmed.slice("artifact://".length);
  const slashIdx = withoutScheme.indexOf("/");
  if (slashIdx === -1) {
    return {
      scheme: "artifact",
      artifactId: withoutScheme,
      path: "/",
      raw: trimmed,
    };
  }
  return {
    scheme: "artifact",
    artifactId: withoutScheme.slice(0, slashIdx),
    path: withoutScheme.slice(slashIdx) || "/",
    raw: trimmed,
  };
}

function frameAddress({ artifactId, path }: ParsedArtifactUri): string {
  // Encode address-bar text once. Preserve existing valid percent-escapes for the
  // native handler, which validates and decodes each path segment itself.
  const address = encodeURI(`artifact://${artifactId}${path}`);
  return address.replace(/%25([0-9a-fA-F]{2})/g, "%$1");
}

export interface ArtifactPreviewSurfaceProps {
  /** Target `artifact://<artifactId>/...` preview URL. */
  url?: string | null;
  /** Optional display title for the previewed artifact. */
  title?: string | null;
  /**
   * Iframe sandbox attribute. Defaults to `"allow-scripts"`, matching
   * `BrowserView`'s `artifact://` iframe security contract.
   */
  sandbox?: string;
  /** Compact header layout for narrow side panes. */
  compact?: boolean;
  /** Called after reload is triggered. */
  onReload?: () => void;
  /** Optional handler to copy the `artifact://` URI (defaults to `navigator.clipboard`). */
  onCopyUrl?: (url: string) => void | Promise<void>;
  /** Optional handler to open the artifact externally or in a dedicated tab. */
  onOpenExternal?: (url: string) => void;
  /** Optional callback to toggle visual React-Fiber inspection over the artifact. */
  onToggleInspect?: () => void;
  /** Whether visual inspection is currently active. */
  inspecting?: boolean;
  /** Optional overlay children mounted over the preview stage (e.g. `VisualAnnotatorOverlay`). */
  children?: ReactNode;
  className?: string;
}

/**
 * Reusable sandboxed `artifact://` preview surface with AntiMatter-grade header chrome,
 * URI pill, sandbox badge, reload/copy/open actions, and calm empty/loading/error states.
 *
 * Compatible with `BrowserView` / `BrowserPanel` (`data-testid="artifact-preview-frame"`,
 * default `sandbox="allow-scripts"`).
 */
export function ArtifactPreviewSurface({
  url,
  title,
  sandbox = "allow-scripts",
  compact = false,
  onReload,
  onCopyUrl,
  onOpenExternal,
  onToggleInspect,
  inspecting = false,
  children,
  className,
}: ArtifactPreviewSurfaceProps) {
  const trimmedUrl = url?.trim() ?? "";
  const parsed = useMemo(() => (trimmedUrl ? parseArtifactUri(trimmedUrl) : null), [trimmedUrl]);
  const isInvalidUrl = Boolean(trimmedUrl) && !parsed;

  const [reloadNonce, setReloadNonce] = useState(0);
  const [frameState, setFrameState] = useState<"loading" | "ready" | "error">("loading");
  const [timedOut, setTimedOut] = useState(false);
  const [copied, setCopied] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!parsed) return;
    setFrameState("loading");
    setTimedOut(false);
  }, [parsed?.raw, reloadNonce]);

  useEffect(() => {
    if (!parsed || frameState !== "loading") {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), 8000);
    return () => window.clearTimeout(timer);
  }, [parsed?.raw, reloadNonce, frameState]);

  useEffect(() => {
    const el = iframeRef.current;
    if (!el || !parsed) return;
    const onError = () => setFrameState("error");
    el.addEventListener("error", onError);
    return () => el.removeEventListener("error", onError);
  }, [parsed?.raw, reloadNonce]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleReload = () => {
    if (!parsed) return;
    setReloadNonce((n) => n + 1);
    setFrameState("loading");
    onReload?.();
  };

  const handleCopy = async () => {
    if (!parsed) return;
    try {
      if (onCopyUrl) {
        await onCopyUrl(parsed.raw);
      } else {
        await copyText(parsed.raw);
      }
      setCopied(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable in restricted environments
    }
  };

  const iframeTitle = title?.trim() || parsed?.raw || "Artifact preview";
  const sandboxLabel = sandbox.trim() ? "Sandboxed" : "Strict sandbox";

  return (
    <div
      data-testid="artifact-preview-surface"
      className={cn("flex h-full min-h-0 flex-col bg-background", className)}
    >
      {/* Calm AntiMatter preview chrome header */}
      <header className="flex h-9 shrink-0 items-center gap-1.5 px-2.5">
        <div
          data-testid="artifact-uri-pill"
          title={parsed?.raw ?? (trimmedUrl || "No artifact loaded")}
          className="tx-quiet flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1"
        >
          <FileCode2 aria-hidden className="size-3.5 shrink-0 text-accent" />
          {parsed ? (
            <div className="flex min-w-0 items-baseline gap-0.5 font-mono text-support">
              <span className="shrink-0 text-faint">artifact://</span>
              <span className="shrink-0 font-medium text-foreground">{parsed.artifactId}</span>
              <span className="min-w-0 truncate text-muted-foreground">{parsed.path}</span>
            </div>
          ) : (
            <span className="min-w-0 truncate font-mono text-support text-muted-foreground">
              {trimmedUrl || "artifact://"}
            </span>
          )}
        </div>

        <span
          data-testid="artifact-sandbox-badge"
          title={`Iframe sandbox: ${sandbox || "maximum isolation"}`}
          className={cn(
            "tx-quiet inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-support text-muted-foreground",
            compact && "px-1",
          )}
        >
          <Lock aria-hidden className="size-3 text-success" />
          {!compact && <span>{sandboxLabel}</span>}
        </span>

        <div className="flex shrink-0 items-center gap-0.5">
          {onToggleInspect && (
            <Button
              type="button"
              variant={inspecting ? "secondary" : "ghost"}
              size={compact ? "icon-xs" : "xs"}
              aria-label="Inspect artifact elements"
              aria-pressed={inspecting}
              disabled={!parsed}
              onClick={onToggleInspect}
              data-testid="artifact-inspect-button"
            >
              <Crosshair />
              {!compact && <span>Inspect</span>}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Reload artifact"
            disabled={!parsed}
            onClick={handleReload}
            data-testid="artifact-reload-button"
          >
            {frameState === "loading" && parsed ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={copied ? "Copied artifact URL" : "Copy artifact URL"}
            disabled={!parsed}
            onClick={() => void handleCopy()}
            data-testid="artifact-copy-button"
          >
            {copied ? <Check className="text-success" /> : <Copy />}
          </Button>
          {onOpenExternal && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Open artifact"
              disabled={!parsed}
              onClick={() => parsed && onOpenExternal(parsed.raw)}
              data-testid="artifact-open-button"
            >
              <ExternalLink />
            </Button>
          )}
        </div>
      </header>

      {/* Preview stage */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-well/40">
        {!trimmedUrl ? (
          <div
            data-testid="artifact-empty-state"
            className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <div className="tx-quiet flex size-9 items-center justify-center rounded-xl">
              <FileCode2 aria-hidden className="size-4 text-muted-foreground" />
            </div>
            <div className="space-y-0.5">
              <p className="text-body font-medium text-foreground">No artifact preview loaded</p>
              <p className="max-w-xs text-support leading-relaxed text-muted-foreground">
                Open an <code className="rounded bg-well px-1 py-0.5 font-mono text-support">artifact://</code> bundle to render it inside a sandboxed preview frame.
              </p>
            </div>
          </div>
        ) : isInvalidUrl ? (
          <div
            role="alert"
            data-testid="artifact-error-state"
            className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <div className="flex size-9 items-center justify-center rounded-xl bg-destructive/10">
              <AlertCircle aria-hidden className="size-4 text-destructive" />
            </div>
            <div className="space-y-0.5">
              <p className="text-body font-medium text-foreground">Invalid artifact URL</p>
              <p className="max-w-sm break-all font-mono text-support text-muted-foreground">
                {trimmedUrl}
              </p>
              <p className="text-support text-muted-foreground">
                Expected a sandboxed <code className="font-mono text-support">artifact://&lt;id&gt;/...</code> address.
              </p>
            </div>
          </div>
        ) : (
          <>
            <iframe
              ref={iframeRef}
              key={`${parsed!.raw}::${reloadNonce}`}
              src={frameAddress(parsed!)}
              title={iframeTitle}
              sandbox={sandbox}
              data-testid="artifact-preview-frame"
              onLoad={() => setFrameState("ready")}
              onError={() => setFrameState("error")}
              className="h-full w-full border-0 bg-background"
            />

            {frameState === "loading" && (
              <div
                role="status"
                data-testid="artifact-loading-state"
                className={cn(
                  "absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/75 backdrop-blur-xs",
                  !timedOut && "pointer-events-none",
                )}
              >
                <div
                  className={cn(
                    "inline-flex items-center gap-2 rounded-lg bg-popover px-3 py-1.5 text-support text-muted-foreground",
                  )}
                >
                  {timedOut ? <FileCode2 aria-hidden className="size-3.5 text-accent" /> : <ProcessingMark decorative />}
                  <span>{timedOut ? "Preview is taking longer than expected…" : "Loading artifact preview…"}</span>
                </div>
                {timedOut && (
                  <Button type="button" variant="outline" size="xs" data-testid="artifact-timeout-retry" onClick={handleReload}>
                    <RotateCw />
                    <span>Retry</span>
                  </Button>
                )}
              </div>
            )}

            {frameState === "error" && (
              <div
                role="alert"
                data-testid="artifact-error-state"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-background/95 px-6 text-center"
              >
                <div className="flex size-9 items-center justify-center rounded-xl bg-destructive/10">
                  <AlertCircle aria-hidden className="size-4 text-destructive" />
                </div>
                <div className="space-y-0.5">
                  <p className="text-body font-medium text-foreground">Artifact failed to load</p>
                  <p className="max-w-sm truncate font-mono text-support text-muted-foreground">
                    {parsed!.raw}
                  </p>
                </div>
                <Button type="button" variant="outline" size="xs" onClick={handleReload}>
                  <RotateCw />
                  <span>Retry</span>
                </Button>
              </div>
            )}
          </>
        )}

        {children}
      </div>
    </div>
  );
}
