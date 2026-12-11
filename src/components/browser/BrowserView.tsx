import { PrivacyImage } from "@/components/ui/privacy-image";
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowLeft, ArrowRight, Crosshair, Ellipsis, ExternalLink, Globe, MessageSquarePlus, Pause, Play, RotateCw, Sparkles } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import type { BrowserPage } from "@/lib/api";
import { elementAtPagePoint, lastFrame, navigateBrowserPage, sendPageInput, setScreencast, subscribeFrames, useBrowser, watchScreencast } from "@/lib/browser";
import { sendBrowserNotesToComposer, type BrowserAnnotation } from "@/lib/browserAnnotations";
import { insertText, isFocusEscapeKey, keyEvents, keyForPage, mouseEvent, nextClickCount, toPagePoint, viewportEvent, wheelEvent, wheelPixels, modifiersOf, type PageInputEvent } from "@/lib/browserInput";
import { injectVisualAnnotationIntoComposer, isArtifactPreviewUrl } from "@/lib/remoteDevProxy";
import type { ElementAnnotationTarget } from "@/lib/reactFiberAnnotator";
import { VisualAnnotatorOverlay, type VisualAnnotatorOverlayProps } from "@/components/preview/VisualAnnotatorOverlay";
import { BrowserAnnotationOverlay } from "./BrowserAnnotationOverlay";
import { ArtifactPreviewSurface } from "@/components/preview/ArtifactPreviewSurface";

const modifiersFrom = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => ({ altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey });
import { openExternalWebUrl } from "@/lib/externalUrl";
import { isMac } from "@/lib/hotkeys";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import type { SessionEntry } from "@/types/session";

/**
 * One browser page: a toolbar, and the page itself. The page runs in a
 * headless Chromium the agent drives too; here it is laid out at this view's
 * size and pixel ratio, streamed over DevTools and driven from here, so it
 * behaves as a page inside the app: clicks, drags, the wheel, keys and pasted
 * text reach it, and the reader works in the same page the agent does.
 * "Open in browser" hands the address to the default browser for what an
 * embedded page cannot do (extensions, the reader's own sign-ins).
 *
 * `compact` is the side panel's: the toolbar keeps to icons and the footer
 * keeps to the title.
 */
export function BrowserView({
  session,
  page,
  active,
  compact,
  inspectPoint,
}: {
  session: Pick<SessionEntry, "id">;
  page: BrowserPage;
  active: boolean;
  compact?: boolean;
  /** Optional custom React-Fiber point inspector passed to `VisualAnnotatorOverlay`. */
  inspectPoint?: VisualAnnotatorOverlayProps["inspectPoint"];
}) {
  const browser = useBrowser();
  const cast = browser.screencast[page.id];
  const [paused, setPaused] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [artifactUrl, setArtifactUrl] = useState<string | null>(() =>
    isArtifactPreviewUrl(page.url) ? page.url : null,
  );
  const [frozenSrc, setFrozenSrc] = useState("");
  const [notes, setNotes] = useState<BrowserAnnotation[]>([]);
  const [sendingNotes, setSendingNotes] = useState(false);
  const [draft, setDraft] = useState(page.url);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [focused, setFocused] = useState(false);
  const [captureKeys, setCaptureKeys] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  /** The page's size in CSS pixels, from the last frame: what preview points scale to. */
  const pageSize = useRef({ width: 0, height: 0 });
  const effectiveUrl = artifactUrl ?? page.url;
  const isArtifact = isArtifactPreviewUrl(effectiveUrl);
  const live = active && !paused && !isArtifact;

  // The address bar follows the page unless the reader is typing in it.
  useEffect(() => {
    setArtifactUrl(isArtifactPreviewUrl(page.url) ? page.url : null);
  }, [page.url]);

  useEffect(() => {
    if (!editing) setDraft(effectiveUrl);
  }, [effectiveUrl, editing]);

  useEffect(() => (live ? watchScreencast(page.id) : undefined), [live, page.id]);

  // A stream that ends while the page is in view (the app restarted, the connection dropped) is started again, a few times.
  const restarts = useRef(0);
  useEffect(() => {
    if (cast?.state === "live") restarts.current = 0;
    if (!live || cast?.state !== "ended" || restarts.current >= 3) return;
    const id = window.setTimeout(() => {
      restarts.current += 1;
      void setScreencast(page.id, true).catch((e) => setError(errorMessage(e)));
    }, 500 * (restarts.current + 1));
    return () => window.clearTimeout(id);
  }, [live, cast?.state, page.id]);

  useEffect(() => {
    if (!live) return;
    return subscribeFrames(page.id, (frame) => {
      const img = imgRef.current;
      if (!img) return;
      img.src = `data:image/jpeg;base64,${frame.data}`;
      if (frame.width && frame.height) pageSize.current = { width: frame.width, height: frame.height };
      setHasFrame(true);
    });
  }, [live, page.id]);

  // Input goes out once a frame: moves and wheel turns between two frames merge into one.
  const queue = useRef<PageInputEvent[]>([]);
  const pendingMove = useRef<PageInputEvent | null>(null);
  const pendingWheel = useRef<{ x: number; y: number; dx: number; dy: number; modifiers: number } | null>(null);
  const frame = useRef(0);
  const flush = () => {
    frame.current = 0;
    const events = queue.current;
    queue.current = [];
    if (pendingMove.current) events.push(pendingMove.current);
    pendingMove.current = null;
    const wheel = pendingWheel.current;
    pendingWheel.current = null;
    if (wheel) events.push(wheelEvent({ x: wheel.x, y: wheel.y }, wheel.dx, wheel.dy, wheel.modifiers));
    if (events.length) void sendPageInput(page.id, events).catch((e) => setError(errorMessage(e)));
  };
  const schedule = () => {
    if (!frame.current) frame.current = requestAnimationFrame(flush);
  };
  const send = (event: PageInputEvent) => {
    // What came before it (a move, a wheel turn) goes first: order is the page's sense of the gesture.
    if (pendingMove.current) queue.current.push(pendingMove.current);
    pendingMove.current = null;
    queue.current.push(event);
    schedule();
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const pointAt = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    const size = pageSize.current;
    if (!img || !size.width) return null;
    return toPagePoint(clientX, clientY, img.getBoundingClientRect(), size);
  };
  const interactive = live && hasFrame && cast?.state === "live" && !annotating && !inspecting;

  // The page is laid out at this view's size: on resize, and each time a stream starts (a new connection drops the last size).
  const streaming = live && cast?.state === "live";
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !streaming) return;
    let timer = 0;
    let last = "";
    const fit = () => {
      // Never send a degenerate 200x200 viewport while the Right Panel is hidden or mid-animation.
      if (el.clientWidth < 100 || el.clientHeight < 100) return;
      const event = viewportEvent(el.clientWidth, el.clientHeight, window.devicePixelRatio || 1);
      const key = JSON.stringify(event.params);
      if (key === last) return;
      last = key;
      void sendPageInput(page.id, [event]).catch((e) => setError(errorMessage(e)));
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(fit, 100);
    });
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
    };
  }, [streaming, hasFrame, page.id]);

  /** The press the page holds (to release it however the gesture ends), and the last press, for counting clicks. */
  const held = useRef<{ point: { x: number; y: number }; button: number; count: number } | null>(null);
  const lastPress = useRef<{ at: number; x: number; y: number; button: number; count: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (annotating) return;
    setCaptureKeys(true);
    surfaceRef.current?.focus({ preventScroll: true });
    const point = pointAt(e.clientX, e.clientY);
    if (!interactive || !point) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const press = { at: e.timeStamp, x: e.clientX, y: e.clientY, button: e.button };
    const count = nextClickCount(lastPress.current, press);
    lastPress.current = { ...press, count };
    held.current = { point, button: e.button, count };
    send(mouseEvent("mousePressed", point, { ...modifiersFrom(e), button: e.button, buttons: e.buttons, detail: count }));
  };
  const release = (e: PointerEvent<HTMLDivElement>, at?: { x: number; y: number } | null) => {
    const press = held.current;
    if (!press) return;
    held.current = null;
    send(mouseEvent("mouseReleased", at ?? press.point, { ...modifiersFrom(e), button: press.button, buttons: 0, detail: press.count }));
  };
  // The page always hears the button go up, even when the gesture ends off the preview or is cancelled.
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => release(e, pointAt(e.clientX, e.clientY));
  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => release(e);
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const point = pointAt(e.clientX, e.clientY);
    if (!interactive || !point) return;
    pendingMove.current = mouseEvent("mouseMoved", point, e);
    schedule();
  };

  // The wheel scrolls the page, not the panel: a listener that may prevent the default.
  const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (e: WheelEvent) => {
    const point = pointAt(e.clientX, e.clientY);
    if (!interactive || !point) return;
    e.preventDefault();
    const height = pageSize.current.height;
    const wheel = (pendingWheel.current ??= { ...point, dx: 0, dy: 0, modifiers: modifiersOf(e) });
    wheel.x = point.x;
    wheel.y = point.y;
    wheel.dx += wheelPixels(e.deltaX, e.deltaMode, height);
    wheel.dy += wheelPixels(e.deltaY, e.deltaMode, height);
    schedule();
  };
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelHandlerRef.current(e);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (annotating) return;
    if (isFocusEscapeKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      setCaptureKeys(false);
      addressRef.current?.focus();
      return;
    }
    if (!interactive || e.nativeEvent.isComposing) return;
    if (!captureKeys && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      e.stopPropagation();
      setCaptureKeys(true);
      return;
    }
    if (!keyForPage(e, isMac, { captureTab: captureKeys })) return;
    e.preventDefault();
    e.stopPropagation();
    send(keyEvents("down", e, isMac));
  };
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive || !keyForPage(e, isMac, { captureTab: captureKeys })) return;
    e.preventDefault();
    send(keyEvents("up", e, isMac));
  };
  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const text = e.clipboardData.getData("text/plain");
    if (!interactive || !text) return;
    e.preventDefault();
    send(insertText(text));
  };

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const url = draft.trim();
    setEditing(false);
    if (!url) return;
    if (isArtifactPreviewUrl(url)) {
      setArtifactUrl(url);
      setError(null);
      return;
    }
    setArtifactUrl(null);
    void run("goto", () => navigateBrowserPage(page.id, "goto", url));
    surfaceRef.current?.focus({ preventScroll: true });
  };

  const status = isArtifact
    ? null
    : cast?.state === "error"
      ? cast.message ?? "Preview failed."
      : paused
        ? "Preview paused."
        : cast?.state === "live"
          ? null
          : cast?.state === "ended"
            ? "Preview ended."
            : "Starting preview…";

  const toggleAnnotate = () => {
    if (annotating) {
      setAnnotating(false);
      return;
    }
    setInspecting(false);
    const frame = lastFrame(page.id);
    const snapshot = imgRef.current?.src || (frame ? `data:image/jpeg;base64,${frame.data}` : "");
    setFrozenSrc(snapshot);
    setAnnotating(true);
  };

  const toggleInspect = () => {
    setInspecting((prev) => {
      const next = !prev;
      if (next) setAnnotating(false);
      return next;
    });
  };

  const defaultScreencastInspect = useCallback(
    async (clientX: number, clientY: number): Promise<ElementAnnotationTarget | null> => {
      const point = pointAt(clientX, clientY);
      if (!point) return null;
      const selector = await elementAtPagePoint(page.id, point.x, point.y);
      if (!selector) return null;
      const rect = surfaceRef.current?.getBoundingClientRect();
      return {
        componentName: null,
        source: null,
        ownerStack: [],
        tagName: selector.split(/[.#[\s:>]/)[0] || "element",
        selector,
        ariaRole: null,
        ariaName: null,
        textPreview: null,
        rect: {
          x: Math.max(0, clientX - (rect?.left ?? 0) - 24),
          y: Math.max(0, clientY - (rect?.top ?? 0) - 14),
          width: 48,
          height: 28,
        },
      };
    },
    [page.id],
  );

  const handleEmitVisualAnnotations = useCallback(
    (promptBlock: string) => {
      injectVisualAnnotationIntoComposer(session.id, promptBlock);
      setInspecting(false);
    },
    [session.id],
  );

  const sendNotes = async () => {
    if (!notes.length || sendingNotes) return;
    setSendingNotes(true);
    setError(null);
    try {
      await sendBrowserNotesToComposer({
        sessionId: session.id,
        pageUrl: page.url,
        pageTitle: page.title,
        imageSrc: frozenSrc,
        annotations: notes,
        fallbackSize: pageSize.current.width ? pageSize.current : undefined,
      });
      setNotes([]);
      setAnnotating(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSendingNotes(false);
    }
  };

  return (
    <div className="@container flex h-full min-h-0 flex-col bg-card" data-testid={`browser-view-${page.id}`}>
      <form onSubmit={submit} className="@container/browser-toolbar flex h-11 shrink-0 items-center gap-1 border-b border-hairline bg-card px-2 @[420px]/browser-toolbar:gap-1.5 @[420px]/browser-toolbar:px-2.5">
        <div className="flex shrink-0 items-center gap-0.5">
          <WithTooltip label="Back">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Back" disabled={busy != null} onClick={() => void run("back", () => navigateBrowserPage(page.id, "back"))}>
              <ArrowLeft />
            </Button>
          </WithTooltip>
          <WithTooltip label="Forward">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Forward" disabled={busy != null} onClick={() => void run("forward", () => navigateBrowserPage(page.id, "forward"))} className="@max-[420px]/browser-toolbar:hidden">
              <ArrowRight />
            </Button>
          </WithTooltip>
          <WithTooltip label="Reload">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Reload" disabled={busy != null} onClick={() => void run("reload", () => navigateBrowserPage(page.id, "reload"))}>
              <RotateCw className={cn(busy === "reload" && "animate-spin")} />
            </Button>
          </WithTooltip>
        </div>
        <div
          data-testid="browser-address-bar"
          className="flex h-8 min-w-[140px] flex-1 items-center gap-1.5 rounded-full bg-well px-2.5 shadow-hairline focus-within:ring-2 focus-within:ring-ring/40 @[420px]/browser-toolbar:gap-2 @[420px]/browser-toolbar:px-3"
        >
          {isArtifact ? (
            <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden />
          ) : (
            <Globe className="size-3.5 shrink-0 text-faint" aria-hidden />
          )}
          <input
            ref={addressRef}
            aria-label="Address"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={(event) => {
              setEditing(true);
              event.currentTarget.select();
            }}
            onBlur={() => setEditing(false)}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-faint"
            placeholder="Enter a URL"
          />
          {isArtifact && (
            <span className="hidden shrink-0 rounded-full bg-selected px-2 py-0.5 text-2xs font-medium text-foreground shadow-hairline @[460px]:inline-flex">
              Artifact
            </span>
          )}
        </div>
        <WithTooltip label="Inspect React components and send annotations to the composer">
          <Button
            type="button"
            variant={inspecting ? "secondary" : "ghost"}
            size="xs"
            aria-label="Inspect elements"
            aria-pressed={inspecting}
            onClick={toggleInspect}
            data-testid="browser-inspect-button"
            className={cn(
              "h-7 shrink-0 gap-1.5 rounded-full text-xs font-medium @max-[420px]/browser-toolbar:hidden",
              compact ? "px-2 @[460px]:px-2.5" : "px-2.5",
              inspecting ? "bg-selected text-foreground shadow-hairline" : "shadow-hairline",
            )}
          >
            <Crosshair className="size-3.5" />
            <span className={cn(compact && "hidden @[460px]:inline")}>Inspect</span>
          </Button>
        </WithTooltip>
        <WithTooltip label="Annotate page and send notes to the agent">
          <Button
            type="button"
            variant={annotating ? "secondary" : "ghost"}
            size="xs"
            aria-label="Notes"
            aria-pressed={annotating}
            onClick={toggleAnnotate}
            data-testid="browser-notes-button"
            className={cn(
              "h-7 shrink-0 gap-1.5 rounded-full text-xs font-medium @max-[420px]/browser-toolbar:hidden",
              compact ? "px-2 @[460px]:px-2.5" : "px-2.5",
              annotating && "bg-selected text-foreground shadow-hairline",
            )}
          >
            <MessageSquarePlus className="size-3.5" />
            <span className={cn(compact && "hidden @[460px]:inline")}>Notes{notes.length > 0 ? ` ${notes.length}` : ""}</span>
            {compact && notes.length > 0 && <span className="@[460px]:hidden tabular-nums">{notes.length}</span>}
          </Button>
        </WithTooltip>
        <WithTooltip label={paused ? "Resume preview" : "Pause preview"}>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={paused ? "Resume preview" : "Pause preview"} aria-pressed={paused} onClick={() => setPaused((v) => !v)} className="@max-[420px]/browser-toolbar:hidden">
            {paused ? <Play /> : <Pause />}
          </Button>
        </WithTooltip>
        <WithTooltip label="Open in your browser">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Open in browser" disabled={!/^https?:/i.test(page.url)} onClick={() => void openExternalWebUrl(page.url, { allowHttp: true }).catch((e) => setError(errorMessage(e)))} className="@max-[420px]/browser-toolbar:hidden">
            <ExternalLink />
          </Button>
        </WithTooltip>
        <DropdownMenu>
          <WithTooltip label="More browser actions">
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="More browser actions"
                data-testid="browser-toolbar-overflow"
                className={cn(
                  "hidden shrink-0 @max-[420px]/browser-toolbar:inline-flex",
                  (inspecting || annotating || paused) && "bg-selected text-foreground",
                )}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
          </WithTooltip>
          <DropdownMenuContent align="end" className="min-w-44" data-testid="browser-toolbar-overflow-menu">
            <DropdownMenuItem disabled={busy != null} onSelect={() => void run("forward", () => navigateBrowserPage(page.id, "forward"))}>
              <ArrowRight /> Forward
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={toggleInspect}>
              <Crosshair /> {inspecting ? "Stop inspecting" : "Inspect elements"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={toggleAnnotate}>
              <MessageSquarePlus /> {annotating ? "Close notes" : `Notes${notes.length > 0 ? ` (${notes.length})` : ""}`}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setPaused((v) => !v)}>
              {paused ? <Play /> : <Pause />} {paused ? "Resume preview" : "Pause preview"}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!/^https?:/i.test(page.url)} onSelect={() => void openExternalWebUrl(page.url, { allowHttp: true }).catch((e) => setError(errorMessage(e)))}>
              <ExternalLink /> Open in browser
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </form>
      <div
        ref={surfaceRef}
        tabIndex={0}
        role="application"
        aria-label={page.title ? `Page: ${page.title}` : "Page"}
        aria-roledescription="browser page"
        aria-description={
          captureKeys
            ? "Keyboard input is captured by the page. Press Shift+Escape to return to the address bar."
            : "Press Enter to capture Tab keys inside the page, Tab to move past it, or Shift+Escape to return to the address bar."
        }
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onPointerMove={onPointerMove}
        onContextMenu={(e) => interactive && e.preventDefault()}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPaste={onPaste}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setCaptureKeys(false);
        }}
        className="relative flex min-h-0 flex-1 items-start justify-center overflow-hidden bg-well/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        data-testid="browser-surface"
      >
        {isArtifact ? (
          <div className="flex h-full w-full flex-col overflow-hidden p-2.5" data-testid="browser-artifact-frame">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-card shadow-sheet hairline">
              <ArtifactPreviewSurface
                url={effectiveUrl}
                title={page.title || effectiveUrl}
                compact={compact}
                className="h-full w-full rounded-none border-0 shadow-none"
              />
            </div>
          </div>
        ) : (
          <PrivacyImage
            ref={imgRef}
            alt={page.title ? `Preview of ${page.title}` : "Page preview"}
            className={cn(
              // Laid out at this view's size, the page fills it.
              "h-full w-full select-none object-contain object-top",
              interactive ? "cursor-default" : "",
              // Where the keys go: a ring on the page while it has them.
              focused && interactive && "ring-1 ring-accent/60",
              !hasFrame && "hidden",
            )}
            draggable={false}
          />
        )}
        {status && !annotating && !inspecting && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
            <Globe className="size-6 text-faint" aria-hidden />
            <span>{status}</span>
            {cast?.state === "error" && (
              <Button size="xs" variant="outline" onClick={() => void run("retry", () => setScreencast(page.id, true))}>
                Retry
              </Button>
            )}
          </div>
        )}
        {annotating && (
          <BrowserAnnotationOverlay
            pageId={page.id}
            pageUrl={effectiveUrl}
            pageSize={pageSize.current}
            frozenSrc={frozenSrc}
            notes={notes}
            onNotesChange={setNotes}
            onSend={sendNotes}
            onExit={() => setAnnotating(false)}
            sending={sendingNotes}
            compact={compact}
          />
        )}
        {inspecting && (
          <VisualAnnotatorOverlay
            active={inspecting}
            containerRef={surfaceRef}
            inspectPoint={inspectPoint ?? (isArtifact ? undefined : defaultScreencastInspect)}
            pageUrl={effectiveUrl}
            onEmitToPrompt={handleEmitVisualAnnotations}
            onClose={() => setInspecting(false)}
            compact={compact}
          />
        )}
      </div>
      <div className="flex h-7 shrink-0 items-center gap-2 border-t border-hairline bg-card px-3 text-2xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate" title={page.title || page.url}>
          {page.title || page.url}
        </span>
        {focused && interactive && (
          <span className="shrink-0 text-faint" data-testid="browser-focus-hint">
            {captureKeys ? "Shift+Esc to leave page" : "Enter to capture Tab · Tab to leave"}
          </span>
        )}
        {error && <span role="alert" className="max-w-[40%] truncate text-destructive" title={error}>{error}</span>}
        {!compact && <span className="shrink-0 font-mono text-faint" title="Pass this id with --page to target the page from the CLI">{page.browserPageId}</span>}
        {!compact && <span className="shrink-0 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-faint">{page.profileId}</span>}
      </div>
    </div>
  );
}
