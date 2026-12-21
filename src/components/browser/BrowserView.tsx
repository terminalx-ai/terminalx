import { Popover as RadixPopover } from "radix-ui";
import { copyText } from "@/lib/clipboard";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  EllipsisVertical,
  ExternalLink,
  Globe,
  KeyRound,
  MessageSquarePlus,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  RotateCw,
  Smartphone,
  Sparkles,
  Sun,
  Tablet,
  Terminal,
  Trash2,
  Wrench,
  X,
  ZoomIn,
  ZoomOut,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { WithTooltip } from "@/components/ui/tooltip";
import type { BrowserPage } from "@/lib/api";
import {
  ackBrowserFrame,
  captureFullPageScreenshot,
  clearBrowserConsole,
  clearBrowserFind,
  clearBrowserSiteData,
  copyBrowserSelection,
  elementAtPagePoint,
  elementInfoAtPagePoint,
  findInBrowserPage,
  getBrowserDevtoolsUrl,
  inspectElementAtPagePoint,
  isPanelBrowserPage,
  lastFrame,
  listBrowserProfiles,
  navigateBrowserPage,
  openBrowserPage,
  openBrowserTab,
  pasteBrowserText,
  previewBrowserStyleTweak,
  readBrowserComputedStyles,
  sendPageInput,
  setPreviewSettings,
  setScreencast,
  subscribeFrames,
  useBrowserSelector,
  watchScreencast,
  type BrowserConsoleEntry,
  type ScreencastOptions,
} from "@/lib/browser";
import { createBrowserFramePainter, frameToDataUrl } from "@/lib/browserFrameProtocol";
import {
  sendBrowserNotesToComposer,
  sendBrowserScreenshotToComposer,
  type BrowserAnnotation,
} from "@/lib/browserAnnotations";
import {
  VIEWPORT_PRESETS,
  ZOOM_LEVELS,
  colorSchemeEvent,
  computeViewportMetrics,
  cpuThrottleEvent,
  editingCommand,
  focusEmulationEvent,
  formatConsoleEntriesForChat,
  insertText,
  isFocusEscapeKey,
  keyEvents,
  keyForPage,
  modifiersOf,
  mouseEvent,
  networkThrottleEvent,
  nextClickCount,
  normalizeBrowserUrl,
  normalizeClipboardTextForPaste,
  pageRectToViewportRect,
  stepBrowserZoom,
  toPagePoint,
  touchEmulationEvent,
  viewportEvent,
  wheelEvent,
  wheelPixels,
  type CpuThrottleRate,
  type PageInputEvent,
  type RectBox,
  type ViewportPresetId,
  type ZoomMode,
} from "@/lib/browserInput";
import { injectVisualAnnotationIntoComposer, isArtifactPreviewUrl } from "@/lib/remoteDevProxy";
import type { ElementAnnotationTarget } from "@/lib/reactFiberAnnotator";
import { VisualAnnotatorOverlay, type VisualAnnotatorOverlayProps } from "@/components/preview/VisualAnnotatorOverlay";
import { BrowserAnnotationOverlay } from "./BrowserAnnotationOverlay";
import { BrowserConsoleDrawer } from "./BrowserConsoleDrawer";
import { ArtifactPreviewSurface } from "@/components/preview/ArtifactPreviewSurface";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { isMac } from "@/lib/hotkeys";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import type { SessionEntry } from "@/types/session";

const modifiersFrom = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => ({
  altKey: e.altKey,
  ctrlKey: e.ctrlKey,
  metaKey: e.metaKey,
  shiftKey: e.shiftKey,
});

function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let disposed = false;
    let mql: MediaQueryList | null = null;
    const listen = () => {
      if (disposed) return;
      const current = window.devicePixelRatio || 1;
      setDpr(current);
      mql = window.matchMedia(`(resolution: ${current}dppx)`);
      mql.addEventListener?.("change", onChange, { once: true });
    };
    const onChange = () => {
      mql?.removeEventListener?.("change", onChange);
      if (!disposed) listen();
    };
    listen();
    return () => {
      disposed = true;
      mql?.removeEventListener?.("change", onChange);
      mql = null;
    };
  }, []);
  return dpr;
}

const EMPTY_CONSOLE: BrowserConsoleEntry[] = [];

/**
 * One browser page: a toolbar, and the page itself. The page runs in a
 * headless Chromium the agent drives too; here it is laid out at this view's
 * size and pixel ratio, streamed over DevTools and driven from here, so it
 * behaves as a page inside the app: clicks, drags, the wheel, keys and pasted
 * text reach it, and the reader works in the same page the agent does.
 * "Open in browser" hands the address to the default browser for what an
 * embedded page cannot do (extensions, the reader's own sign-ins).
 *
 * The toolbar adapts to the pane width. The side panel also uses `compact`
 * to shorten the footer and simplify the overlays.
 */
export function BrowserView({
  session,
  page,
  active,
  compact,
  inspectPoint,
  onOpenImport,
}: {
  session: Pick<SessionEntry, "id">;
  page: BrowserPage;
  active: boolean;
  compact?: boolean;
  /** Optional custom React-Fiber point inspector passed to `VisualAnnotatorOverlay`. */
  inspectPoint?: VisualAnnotatorOverlayProps["inspectPoint"];
  /** Optional callback to open the Import Browser Logins dialog. */
  onOpenImport?: () => void;
}) {
  const cast = useBrowserSelector((s) => s.screencast[page.id]);
  const pageState = useBrowserSelector((s) => s.pageState?.[page.id]);
  const consoleEntries = useBrowserSelector((s) => s.consoleEntries?.[page.id] ?? EMPTY_CONSOLE);
  const settings = useBrowserSelector((s) => s.previewSettings?.[page.id]);
  const storePages = useBrowserSelector((s) => s.pages);
  const dpr = useDevicePixelRatio();
  const [paused, setPaused] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [artifactUrl, setArtifactUrl] = useState<string | null>(() =>
    isArtifactPreviewUrl(page.url) ? page.url : null,
  );
  const [frozenSrc, setFrozenSrc] = useState("");
  const [frozenSize, setFrozenSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [notes, setNotes] = useState<BrowserAnnotation[]>([]);
  const [sendingNotes, setSendingNotes] = useState(false);
  const [sendingScreenshot, setSendingScreenshot] = useState(false);
  const [sendingFullScreenshot, setSendingFullScreenshot] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [draft, setDraft] = useState(page.url);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(() => Boolean(lastFrame(page.id)));
  const [frameDims, setFrameDims] = useState<{ width: number; height: number }>(() => {
    const cached = lastFrame(page.id);
    return cached && cached.width && cached.height ? { width: cached.width, height: cached.height } : { width: 0, height: 0 };
  });
  const [focused, setFocused] = useState(false);
  const [captureKeys, setCaptureKeys] = useState(false);

  // Viewport preset, rotation, zoom, stream format, and emulation controls
  const [viewportMode, setViewportMode] = useState<ViewportPresetId>("fit");
  const [rotated, setRotated] = useState(false);
  const [customWidth, setCustomWidth] = useState("1280");
  const [customHeight, setCustomHeight] = useState("800");
  const [zoom, setZoom] = useState<ZoomMode>("fit");
  const streamFormat = settings?.format ?? "png";
  const [viewportOpen, setViewportOpen] = useState(false);
  const [anchorViewportToOverflow, setAnchorViewportToOverflow] = useState(false);

  // In-page Find bar state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findResult, setFindResult] = useState<{ total: number; current: number }>({ total: 0, current: 0 });
  const findInputRef = useRef<HTMLInputElement>(null);
  const findSeqRef = useRef(0);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const findActiveRef = useRef(false);

  // Inline Profile Switcher state
  const [profilePopoverOpen, setProfilePopoverOpen] = useState(false);
  const [availableProfiles, setAvailableProfiles] = useState<string[]>([]);
  const [newProfileName, setNewProfileName] = useState("");
  const [switchingProfile, setSwitchingProfile] = useState(false);

  const frameBoxRef = useRef<HTMLDivElement>(null);
  const imgARef = useRef<HTMLImageElement>(null);
  const imgBRef = useRef<HTMLImageElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const viewportTriggerRef = useRef<HTMLButtonElement>(null);
  const pendingViewportOpenRef = useRef(false);
  const justFocusedAddressRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const lastKeyPasteAtRef = useRef(0);
  const mountedRef = useRef(true);
  const pageIdRef = useRef(page.id);
  pageIdRef.current = page.id;
  const hasFrameRef = useRef(hasFrame);
  const mediaRectRef = useRef<RectBox | null>(null);
  const [surfaceSize, setSurfaceSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  /** The page's size in CSS pixels, from the last frame: what preview points scale to. */
  const pageSize = useRef(frameDims);
  const effectiveUrl = artifactUrl ?? page.url;
  const isArtifact = isArtifactPreviewUrl(effectiveUrl);
  const live = active && !paused && !isArtifact;
  const isLoading = Boolean(pageState?.loading) || busy === "goto" || busy === "reload" || busy === "hardReload";
  const canGoBack = pageState ? pageState.canGoBack : true;
  const canGoForward = pageState ? pageState.canGoForward : true;

  const fixedViewport = useMemo<{ width: number; height: number; mobile: boolean } | null>(() => {
    if (viewportMode === "fit") return null;
    if (viewportMode === "custom") {
      const w = Math.max(200, Math.min(3840, Number.parseInt(customWidth, 10) || 1280));
      const h = Math.max(200, Math.min(3840, Number.parseInt(customHeight, 10) || 800));
      return rotated ? { width: h, height: w, mobile: false } : { width: w, height: h, mobile: false };
    }
    const preset = VIEWPORT_PRESETS.find((p) => p.id === viewportMode);
    if (!preset) return null;
    return rotated
      ? { width: preset.height, height: preset.width, mobile: preset.mobile }
      : { width: preset.width, height: preset.height, mobile: preset.mobile };
  }, [viewportMode, rotated, customWidth, customHeight]);

  const buildScreencastOptions = useCallback((): ScreencastOptions => {
    const el = surfaceRef.current;
    const width = fixedViewport ? fixedViewport.width : el?.clientWidth ?? 0;
    const height = fixedViewport ? fixedViewport.height : el?.clientHeight ?? 0;
    const mobile = fixedViewport ? fixedViewport.mobile : false;
    const viewport =
      width >= 100 && height >= 100 ? computeViewportMetrics(width, height, dpr, { mobile }) : undefined;
    return {
      ...(viewport ? { viewport } : {}),
      format: streamFormat,
      ...(streamFormat === "jpeg" ? { quality: 94 } : {}),
    };
  }, [dpr, fixedViewport, streamFormat]);

  // Track mount lifetime so in-flight async operations never update state after unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset transient view state if this view switches to a different page id in place.
  useEffect(() => {
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    }
    pendingMove.current = null;
    pendingWheel.current = null;
    held.current = null;
    lastPress.current = null;
    restarts.current = 0;

    const cached = lastFrame(page.id);
    const nextHasFrame = Boolean(cached);
    hasFrameRef.current = nextHasFrame;
    setHasFrame(nextHasFrame);
    const dims = cached && cached.width && cached.height ? { width: cached.width, height: cached.height } : { width: 0, height: 0 };
    pageSize.current = dims;
    setFrameDims(dims);
    setAnnotating(false);
    setInspecting(false);
    setNotes([]);
    setFrozenSrc("");
    setPaused(false);
    setBusy(null);
    setError(null);
    mediaRectRef.current = null;
  }, [page.id]);

  // The address bar follows the page unless the reader is typing in it.
  useEffect(() => {
    setArtifactUrl(isArtifactPreviewUrl(page.url) ? page.url : null);
  }, [page.url]);

  useEffect(() => {
    if (!editing) setDraft(effectiveUrl);
  }, [effectiveUrl, editing]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const initialOptionsRef = useRef(buildScreencastOptions);
  initialOptionsRef.current = buildScreencastOptions;
  useEffect(() => (live ? watchScreencast(page.id, initialOptionsRef.current()) : undefined), [live, page.id]);

  // A selection made during startup is still pending when the stream becomes live.
  const streaming = live && cast?.state === "live";
  useEffect(() => {
    if (!streaming || (cast.format ?? "png") === streamFormat) return;
    void setScreencast(page.id, true, buildScreencastOptions()).catch((e) => setError(errorMessage(e)));
  }, [streaming, cast?.format, streamFormat, page.id, buildScreencastOptions]);

  // A stream that ends while the page is in view (the app restarted, the connection dropped) is started again, a few times.
  const restarts = useRef(0);
  useEffect(() => {
    if (cast?.state === "live") restarts.current = 0;
    if (!live || cast?.state !== "ended" || restarts.current >= 3) return;
    const id = window.setTimeout(() => {
      restarts.current += 1;
      void setScreencast(page.id, true, buildScreencastOptions()).catch((e) => setError(errorMessage(e)));
    }, 500 * (restarts.current + 1));
    return () => window.clearTimeout(id);
  }, [live, cast?.state, page.id, buildScreencastOptions]);

  const refreshMediaRect = useCallback((): RectBox | null => {
    const box = frameBoxRef.current;
    if (box) {
      const rect = box.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const cached: RectBox = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        mediaRectRef.current = cached;
        return cached;
      }
    }
    const img = imgARef.current;
    if (img) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const cached: RectBox = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        mediaRectRef.current = cached;
        return cached;
      }
    }
    mediaRectRef.current = null;
    return null;
  }, []);

  // Keep `mediaRectRef` and `surfaceSize` current without forcing reflows on pointermove/wheel.
  useEffect(() => {
    const surface = surfaceRef.current;
    const frameTarget = frameBoxRef.current ?? imgARef.current;
    const updateGeometry = () => {
      if (surface) {
        const w = Math.floor(surface.clientWidth);
        const h = Math.floor(surface.clientHeight);
        setSurfaceSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
      refreshMediaRect();
    };
    updateGeometry();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateGeometry);
    if (observer) {
      if (surface) observer.observe(surface);
      if (frameTarget) observer.observe(frameTarget);
    }
    window.addEventListener("resize", updateGeometry, { passive: true });
    window.addEventListener("scroll", refreshMediaRect, { capture: true, passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateGeometry);
      window.removeEventListener("scroll", refreshMediaRect, { capture: true });
    };
  }, [refreshMediaRect, frameDims.width, frameDims.height, zoom, hasFrame, isArtifact, page.id]);

  useEffect(() => {
    if (!live) return;
    const imgA = imgARef.current;
    const imgB = imgBRef.current;
    if (!imgA || !imgB) return;
    const painter = createBrowserFramePainter([imgA, imgB], {
      onAck: (seq) => ackBrowserFrame(page.id, seq),
      onPainted: (paintedFrame) => {
        if (paintedFrame.width && paintedFrame.height) {
          const prev = pageSize.current;
          if (prev.width !== paintedFrame.width || prev.height !== paintedFrame.height) {
            pageSize.current = { width: paintedFrame.width, height: paintedFrame.height };
            setFrameDims({ width: paintedFrame.width, height: paintedFrame.height });
          }
        }
        if (!hasFrameRef.current) {
          hasFrameRef.current = true;
          setHasFrame(true);
        }
      },
    });
    const unsub = subscribeFrames(page.id, (incomingFrame) => {
      painter.enqueue(incomingFrame);
    });
    return () => {
      unsub();
      painter.dispose();
    };
  }, [live, page.id]);

  // Continuous motion (pointermove, wheel) coalesces per animation frame;
  // discrete actions (clicks, keystrokes, paste) flush pending motion and dispatch immediately (0ms rAF delay).
  const pendingMove = useRef<PageInputEvent | null>(null);
  const pendingWheel = useRef<{ x: number; y: number; dx: number; dy: number; modifiers: number } | null>(null);
  const frame = useRef(0);
  const drainContinuous = (): PageInputEvent[] => {
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    }
    const events: PageInputEvent[] = [];
    if (pendingMove.current) {
      events.push(pendingMove.current);
      pendingMove.current = null;
    }
    const wheel = pendingWheel.current;
    if (wheel) {
      pendingWheel.current = null;
      events.push(wheelEvent({ x: wheel.x, y: wheel.y }, wheel.dx, wheel.dy, wheel.modifiers));
    }
    return events;
  };
  const flushContinuous = () => {
    frame.current = 0;
    const targetPageId = pageIdRef.current;
    const events = drainContinuous();
    if (events.length) {
      void sendPageInput(targetPageId, events).catch((e) => {
        if (mountedRef.current && pageIdRef.current === targetPageId) setError(errorMessage(e));
      });
    }
  };
  const scheduleContinuous = () => {
    if (!frame.current) frame.current = requestAnimationFrame(flushContinuous);
  };
  const sendImmediate = (event: PageInputEvent) => {
    // What came before it (a move, a wheel turn) goes first: order is the page's sense of the gesture.
    const events = drainContinuous();
    events.push(event);
    void sendPageInput(page.id, events).catch((e) => setError(errorMessage(e)));
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const pointAt = (clientX: number, clientY: number, clamp = false) => {
    const size = pageSize.current;
    if ((!frameBoxRef.current && !imgARef.current) || !size.width) return null;
    let rect = mediaRectRef.current;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      rect = refreshMediaRect();
    }
    if (!rect) return null;
    return toPagePoint(clientX, clientY, rect, size, { clamp });
  };
  const interactive = streaming && hasFrame && !annotating && !inspecting;

  // The page is laid out at this view's size (or selected viewport preset): on resize, DPR change, preset change, and stream start.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !streaming) return;
    let timer = 0;
    let last = "";
    const fit = () => {
      const targetW = fixedViewport ? fixedViewport.width : el.clientWidth;
      const targetH = fixedViewport ? fixedViewport.height : el.clientHeight;
      const mobile = fixedViewport ? fixedViewport.mobile : false;
      // Never send a degenerate 200x200 viewport while the Right Panel is hidden or mid-animation.
      if (targetW < 100 || targetH < 100) return;
      const vp = viewportEvent(targetW, targetH, dpr, { mobile });
      const key = JSON.stringify(vp.params);
      if (key === last) return;
      last = key;
      void sendPageInput(page.id, [vp, touchEmulationEvent(mobile)]).catch((e) => setError(errorMessage(e)));
    };
    fit();
    if (fixedViewport) return;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            window.clearTimeout(timer);
            timer = window.setTimeout(fit, 100);
          });
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
    };
  }, [streaming, page.id, dpr, fixedViewport]);

  // Toggle focus emulation when the browser surface gains/loses focus.
  useEffect(() => {
    if (!streaming) return;
    void sendPageInput(page.id, [focusEmulationEvent(focused)]).catch(() => undefined);
  }, [streaming, focused, page.id]);

  // Reapply explicit choices (including Auto and Online) when a view reuses a stream.
  // Leave emulation alone on pages where the reader never set it.
  useEffect(() => {
    if (!streaming || !settings?.colorScheme) return;
    void sendPageInput(page.id, [colorSchemeEvent(settings.colorScheme)]).catch((e) => setError(errorMessage(e)));
  }, [streaming, settings?.colorScheme, page.id]);

  useEffect(() => {
    if (!streaming || !settings?.networkPreset) return;
    void sendPageInput(page.id, [networkThrottleEvent(settings.networkPreset)]).catch((e) => setError(errorMessage(e)));
  }, [streaming, settings?.networkPreset, page.id]);

  useEffect(() => {
    if (!streaming || !settings?.cpuRate) return;
    void sendPageInput(page.id, [cpuThrottleEvent(settings.cpuRate)]).catch((e) => setError(errorMessage(e)));
  }, [streaming, settings?.cpuRate, page.id]);

  /** The press the page holds (to release it however the gesture ends), and the last press, for counting clicks. */
  const held = useRef<{ point: { x: number; y: number }; button: number; count: number } | null>(null);
  const lastPress = useRef<{ at: number; x: number; y: number; button: number; count: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (annotating) return;
    setCaptureKeys(true);
    surfaceRef.current?.focus({ preventScroll: true });
    // Safety refresh in case an ancestor splitter shifted without firing a resize event.
    refreshMediaRect();
    const point = pointAt(e.clientX, e.clientY, false);
    if (!interactive || !point) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const press = { at: e.timeStamp, x: e.clientX, y: e.clientY, button: e.button };
    const count = nextClickCount(lastPress.current, press);
    lastPress.current = { ...press, count };
    held.current = { point, button: e.button, count };
    sendImmediate(mouseEvent("mousePressed", point, { ...modifiersFrom(e), button: e.button, buttons: e.buttons, detail: count }));
  };
  const release = (e: PointerEvent<HTMLDivElement>, at?: { x: number; y: number } | null) => {
    const press = held.current;
    if (!press) return;
    held.current = null;
    sendImmediate(mouseEvent("mouseReleased", at ?? press.point, { ...modifiersFrom(e), button: press.button, buttons: 0, detail: press.count }));
  };
  // The page always hears the button go up, even when the gesture ends off the preview or is cancelled.
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => release(e, pointAt(e.clientX, e.clientY, true));
  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => release(e);
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const point = pointAt(e.clientX, e.clientY, held.current != null);
    if (!interactive || !point) return;
    pendingMove.current = mouseEvent("mouseMoved", point, e);
    scheduleContinuous();
  };

  // The wheel scrolls the page, not the panel: a listener that may prevent the default.
  // Ctrl/Cmd + Wheel steps smooth zoom instead of forwarding to CDP scroll.
  const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY !== 0) {
        setZoom((prev) => stepBrowserZoom(prev, e.deltaY));
      }
      return;
    }
    const point = pointAt(e.clientX, e.clientY, false);
    if (!interactive || !point) return;
    e.preventDefault();
    const height = pageSize.current.height;
    const dx = wheelPixels(e.deltaX, e.deltaMode, height);
    const dy = wheelPixels(e.deltaY, e.deltaMode, height);
    if (dx === 0 && dy === 0) return;
    const wheel = (pendingWheel.current ??= { ...point, dx: 0, dy: 0, modifiers: modifiersOf(e) });
    wheel.x = point.x;
    wheel.y = point.y;
    wheel.dx += dx;
    wheel.dy += dy;
    scheduleContinuous();
  };
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelHandlerRef.current(e);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const stepZoom = useCallback((dir: 1 | -1 | 0) => {
    if (dir === 0) {
      setZoom("fit");
      return;
    }
    setZoom((prev) => stepBrowserZoom(prev, dir > 0 ? -1 : 1));
  }, []);

  const runFind = useCallback(
    async (
      query: string,
      options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
    ) => {
      const seq = ++findSeqRef.current;
      const targetPageId = page.id;
      if (!query) {
        setFindResult({ total: 0, current: 0 });
        if (findActiveRef.current) {
          findActiveRef.current = false;
          void clearBrowserFind(targetPageId).catch(() => undefined);
        }
        return;
      }
      findActiveRef.current = true;
      try {
        const res = await findInBrowserPage(targetPageId, query, {
          forward: options?.forward ?? true,
          findNext: options?.findNext ?? false,
          matchCase: options?.matchCase ?? findMatchCase,
        });
        if (!mountedRef.current || pageIdRef.current !== targetPageId || !findOpenRef.current || findSeqRef.current !== seq) {
          return;
        }
        setFindResult({ total: res?.total ?? 0, current: res?.current ?? 0 });
      } catch {
        if (mountedRef.current && pageIdRef.current === targetPageId && findOpenRef.current && findSeqRef.current === seq) {
          setFindResult({ total: 0, current: 0 });
        }
      }
    },
    [page.id, findMatchCase],
  );

  const closeFind = useCallback(() => {
    findSeqRef.current += 1;
    setFindOpen(false);
    setFindResult({ total: 0, current: 0 });
    if (findActiveRef.current) {
      findActiveRef.current = false;
      void clearBrowserFind(page.id).catch(() => undefined);
    }
    surfaceRef.current?.focus({ preventScroll: true });
  }, [page.id]);

  // Clear find highlights and state when switching pages.
  useEffect(() => {
    const activePageId = page.id;
    findSeqRef.current += 1;
    setFindOpen(false);
    setFindQuery("");
    setFindResult({ total: 0, current: 0 });
    return () => {
      findSeqRef.current += 1;
      if (findActiveRef.current) {
        findActiveRef.current = false;
        void clearBrowserFind(activePageId).catch(() => undefined);
      }
    };
  }, [page.id]);

  // Load available profiles when the profile switcher opens.
  useEffect(() => {
    if (!profilePopoverOpen) return;
    let activeFetch = true;
    void listBrowserProfiles()
      .then((list) => {
        if (activeFetch) setAvailableProfiles(list);
      })
      .catch(() => {
        if (activeFetch) setAvailableProfiles(["default"]);
      });
    return () => {
      activeFetch = false;
    };
  }, [profilePopoverOpen]);

  const mergedProfiles = useMemo(() => {
    const seen = new Set<string>();
    const add = (id: string | null | undefined) => {
      const trimmed = id?.trim();
      if (trimmed && trimmed !== "artifact") seen.add(trimmed);
    };
    add("default");
    for (const id of availableProfiles) add(id);
    for (const p of storePages ?? []) add(p.profileId);
    add(page.profileId);
    return Array.from(seen);
  }, [availableProfiles, storePages, page.profileId]);

  const handleSwitchProfile = async (targetProfile: string) => {
    const trimmed = targetProfile.trim();
    if (!trimmed || switchingProfile) return;
    setProfilePopoverOpen(false);
    if (trimmed === page.profileId) return;
    setSwitchingProfile(true);
    try {
      const workspace = page.workspacePath ?? "";
      const urlToOpen = page.url || undefined;
      if (compact || isPanelBrowserPage(page.id)) {
        await openBrowserPage(workspace, urlToOpen, { showInPanel: true, profile: trimmed });
      } else {
        await openBrowserTab(session.id, workspace, urlToOpen, trimmed);
      }
    } catch (e) {
      if (mountedRef.current) setError(errorMessage(e));
    } finally {
      if (mountedRef.current) setSwitchingProfile(false);
    }
  };

  const run = async (label: string, action: () => Promise<unknown>) => {
    const targetPageId = page.id;
    setBusy(label);
    setError(null);
    try {
      await action();
    } catch (e) {
      if (mountedRef.current && pageIdRef.current === targetPageId) setError(errorMessage(e));
    } finally {
      if (mountedRef.current && pageIdRef.current === targetPageId) setBusy(null);
    }
  };

  const onContainerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (annotating || inspecting) return;
    const primary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const activeEl = document.activeElement;
    const inTextInput =
      activeEl === addressRef.current ||
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement;

    // Cmd/Ctrl+F opens and focuses the in-page Find bar.
    if (primary && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f" && !isArtifact) {
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
      return;
    }
    // Cmd/Ctrl+L focuses and selects the URL bar from anywhere in BrowserView.
    if (primary && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      e.stopPropagation();
      addressRef.current?.focus();
      addressRef.current?.select();
      return;
    }
    // Cmd/Ctrl+R reloads (with Shift = hard reload).
    if (primary && !e.altKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      e.stopPropagation();
      const action = e.shiftKey ? "hardReload" : "reload";
      void run(action, () => navigateBrowserPage(page.id, action));
      return;
    }
    if (inTextInput) return;
    // Alt+Left/Right or Cmd+[/] for history navigation.
    if ((e.altKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowLeft") || (isMac && primary && e.key === "[")) {
      if (canGoBack && busy == null) {
        e.preventDefault();
        e.stopPropagation();
        void run("back", () => navigateBrowserPage(page.id, "back"));
      }
      return;
    }
    if ((e.altKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowRight") || (isMac && primary && e.key === "]")) {
      if (canGoForward && busy == null) {
        e.preventDefault();
        e.stopPropagation();
        void run("forward", () => navigateBrowserPage(page.id, "forward"));
      }
      return;
    }
    // Cmd/Ctrl + / - / 0 zoom controls.
    if (primary && !e.altKey) {
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        e.stopPropagation();
        stepZoom(1);
        return;
      }
      if (e.key === "-") {
        e.preventDefault();
        e.stopPropagation();
        stepZoom(-1);
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        e.stopPropagation();
        stepZoom(0);
        return;
      }
    }
  };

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
    const primary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const lowerKey = e.key.toLowerCase();
    // Native OS clipboard sync for Copy (Cmd/Ctrl+C) and Cut (Cmd/Ctrl+X).
    if (primary && !e.altKey && !e.shiftKey && (lowerKey === "c" || lowerKey === "x")) {
      e.preventDefault();
      e.stopPropagation();
      const cut = lowerKey === "x";
      const targetPageId = page.id;
      const fallbackEvent = keyEvents("down", e, isMac);
      void copyBrowserSelection(targetPageId, cut)
        .then((selected) => {
          if (selected) {
            void navigator.clipboard?.writeText(selected).catch(() => undefined);
          }
        })
        .catch(() => {
          if (mountedRef.current && pageIdRef.current === targetPageId) {
            sendImmediate(fallbackEvent);
          }
        });
      return;
    }
    // Native OS clipboard paste (Cmd/Ctrl+V) works reliably even when WebKit/WebView2
    // does not fire DOM `paste` on a non-editable div.
    if (primary && !e.altKey && !e.shiftKey && lowerKey === "v") {
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        e.preventDefault();
        e.stopPropagation();
        lastKeyPasteAtRef.current = Date.now();
        const targetPageId = page.id;
        void navigator.clipboard
          .readText()
          .then((raw) => {
            if (!raw || !mountedRef.current || pageIdRef.current !== targetPageId) return;
            const normalized = normalizeClipboardTextForPaste(raw);
            return pasteBrowserText(targetPageId, normalized).catch(() => {
              if (mountedRef.current && pageIdRef.current === targetPageId) {
                sendImmediate(insertText(normalized));
              }
            });
          })
          .catch(() => undefined);
        return;
      }
      // Fall through so DOM `onPaste` can handle paste when `clipboard.readText` is unavailable.
      return;
    }
    if (!keyForPage(e, isMac, { captureTab: captureKeys })) return;
    e.preventDefault();
    e.stopPropagation();
    sendImmediate(keyEvents("down", e, isMac));
  };
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const cmd = editingCommand(e, isMac);
    if (cmd === "copy" || cmd === "cut") return;
    if (!keyForPage(e, isMac, { captureTab: captureKeys })) return;
    e.preventDefault();
    sendImmediate(keyEvents("up", e, isMac));
  };
  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (Date.now() - lastKeyPasteAtRef.current < 150) return;
    const raw = e.clipboardData.getData("text/plain");
    if (!interactive || !raw) return;
    e.preventDefault();
    const normalized = normalizeClipboardTextForPaste(raw);
    const targetPageId = page.id;
    void pasteBrowserText(targetPageId, normalized).catch(() => {
      if (mountedRef.current && pageIdRef.current === targetPageId) {
        sendImmediate(insertText(normalized));
      }
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const raw = draft.trim();
    setEditing(false);
    if (!raw) return;
    if (isArtifactPreviewUrl(raw)) {
      setArtifactUrl(raw);
      setError(null);
      return;
    }
    const normalized = normalizeBrowserUrl(raw);
    setDraft(normalized);
    setArtifactUrl(null);
    void run("goto", () => navigateBrowserPage(page.id, "goto", normalized));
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
            : hasFrame
              ? null
              : "Starting preview…";

  const captureCurrentSrc = () => {
    const cached = lastFrame(page.id);
    if (cached) return frameToDataUrl(cached);
    const imgA = imgARef.current;
    const imgB = imgBRef.current;
    if (imgB && imgB.style.opacity === "1" && imgB.src) return imgB.src;
    return imgA?.src || imgB?.src || "";
  };

  const toggleAnnotate = () => {
    if (annotating) {
      setAnnotating(false);
      return;
    }
    setInspecting(false);
    setFrozenSrc(captureCurrentSrc());
    setFrozenSize({ ...pageSize.current });
    setAnnotating(true);
  };

  const toggleInspect = () => {
    setInspecting((prev) => {
      const next = !prev;
      if (next) setAnnotating(false);
      return next;
    });
  };

  const handleCopyUrl = async () => {
    if (!effectiveUrl) return;
    try {
      await copyText(effectiveUrl);
      setCopiedUrl(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedUrl(false), 1400);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleSendScreenshot = async () => {
    if (sendingScreenshot) return;
    const src = captureCurrentSrc();
    if (!src) return;
    const targetPageId = page.id;
    setSendingScreenshot(true);
    setError(null);
    try {
      await sendBrowserScreenshotToComposer({
        sessionId: session.id,
        pageUrl: effectiveUrl,
        pageTitle: page.title,
        imageSrc: src,
        fallbackSize: pageSize.current.width ? pageSize.current : undefined,
      });
    } catch (e) {
      if (mountedRef.current && pageIdRef.current === targetPageId) setError(errorMessage(e));
    } finally {
      if (mountedRef.current && pageIdRef.current === targetPageId) setSendingScreenshot(false);
    }
  };

  const handleSendFullPageScreenshot = async () => {
    if (sendingFullScreenshot) return;
    const targetPageId = page.id;
    setSendingFullScreenshot(true);
    setError(null);
    try {
      const raw = await captureFullPageScreenshot(targetPageId);
      if (!mountedRef.current || pageIdRef.current !== targetPageId) return;
      if (!raw) throw new Error("Empty screenshot returned.");
      const src = raw.startsWith("data:") ? raw : `data:image/png;base64,${raw}`;
      await sendBrowserScreenshotToComposer({
        sessionId: session.id,
        pageUrl: effectiveUrl,
        pageTitle: page.title,
        imageSrc: src,
        fallbackSize: pageSize.current.width ? pageSize.current : undefined,
      });
    } catch (e) {
      if (mountedRef.current && pageIdRef.current === targetPageId) setError(errorMessage(e));
    } finally {
      if (mountedRef.current && pageIdRef.current === targetPageId) setSendingFullScreenshot(false);
    }
  };

  const handleClearSiteDataAndReload = () => {
    void run("clearSiteData", async () => {
      await clearBrowserSiteData(page.id);
      await navigateBrowserPage(page.id, "hardReload");
    });
  };

  const handleOpenDevTools = () => {
    void run("devtools", async () => {
      const url = await getBrowserDevtoolsUrl(page.id);
      try {
        await openExternalWebUrl(url, { allowHttp: true });
      } catch {
        try {
          await copyText(url);
          setError(`Could not open DevTools externally — URL copied to clipboard: ${url}`);
        } catch {
          setError(`Could not open DevTools externally. Open manually: ${url}`);
        }
      }
    });
  };

  const handleSendConsoleToChat = useCallback(
    (entries: readonly BrowserConsoleEntry[]) => {
      const formatted = formatConsoleEntriesForChat(entries, effectiveUrl);
      if (!formatted) return;
      injectVisualAnnotationIntoComposer(session.id, formatted);
    },
    [effectiveUrl, session.id],
  );

  const fiberOptions = useMemo(
    () => (page.workspacePath ? { stripPathPrefix: page.workspacePath } : undefined),
    [page.workspacePath],
  );

  const defaultScreencastInspect = useCallback(
    async (clientX: number, clientY: number): Promise<ElementAnnotationTarget | null> => {
      const target = frameBoxRef.current ?? imgARef.current;
      const size = pageSize.current;
      if (!target || !size.width) return null;
      const imgRect = refreshMediaRect() ?? target.getBoundingClientRect();
      const point = toPagePoint(clientX, clientY, imgRect, size, { clamp: false });
      if (!point) return null;
      const inspected = await inspectElementAtPagePoint(page.id, point.x, point.y, {
        stripPathPrefix: page.workspacePath,
      });
      if (inspected) {
        return {
          ...inspected,
          rect: pageRectToViewportRect(inspected.rect, imgRect, size),
        };
      }
      const info = await elementInfoAtPagePoint(page.id, point.x, point.y, false);
      if (info) {
        const mappedRect = pageRectToViewportRect(info.rect, imgRect, size);
        return {
          componentName: null,
          source: null,
          ownerStack: [],
          tagName: info.tag || "element",
          selector: info.selector || info.tag || "element",
          ariaRole: null,
          ariaName: null,
          textPreview: info.text || null,
          rect: mappedRect,
        };
      }
      const selector = await elementAtPagePoint(page.id, point.x, point.y);
      if (!selector) return null;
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
          x: Math.max(0, clientX - 24),
          y: Math.max(0, clientY - 14),
          width: 48,
          height: 28,
        },
      };
    },
    [page.id, page.workspacePath, refreshMediaRect],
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
    const targetPageId = page.id;
    setSendingNotes(true);
    setError(null);
    try {
      await sendBrowserNotesToComposer({
        sessionId: session.id,
        pageUrl: page.url,
        pageTitle: page.title,
        imageSrc: frozenSrc,
        annotations: notes,
        fallbackSize: frozenSize.width ? frozenSize : pageSize.current.width ? pageSize.current : undefined,
      });
      if (mountedRef.current && pageIdRef.current === targetPageId) {
        setNotes([]);
        setAnnotating(false);
      }
    } catch (e) {
      if (mountedRef.current && pageIdRef.current === targetPageId) setError(errorMessage(e));
    } finally {
      if (mountedRef.current && pageIdRef.current === targetPageId) setSendingNotes(false);
    }
  };

  const openViewportPopover = (fromOverflow = false) => {
    const triggerHidden =
      fromOverflow ||
      !viewportTriggerRef.current ||
      viewportTriggerRef.current.getClientRects().length === 0;
    setAnchorViewportToOverflow(triggerHidden);
    if (fromOverflow) pendingViewportOpenRef.current = true;
    setViewportOpen(true);
  };

  const retryScreencast = () => {
    restarts.current = 0;
    void run("retry", () => setScreencast(page.id, true, buildScreencastOptions()));
  };

  const { errorCount, warningCount } = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    for (const entry of consoleEntries) {
      if (entry.level === "error" || entry.kind === "exception") errors += 1;
      else if (entry.level === "warning") warnings += 1;
    }
    return { errorCount: errors, warningCount: warnings };
  }, [consoleEntries]);
  const consoleIssueCount = errorCount + warningCount;
  const colorScheme = settings?.colorScheme ?? "auto";
  const networkPreset = settings?.networkPreset ?? "online";
  const cpuRate: CpuThrottleRate = settings?.cpuRate ?? 1;
  const emulationActive = colorScheme !== "auto" || networkPreset !== "online" || cpuRate !== 1;
  const viewportActive = viewportMode !== "fit" || zoom !== "fit" || emulationActive;

  const viewportBadge =
    viewportMode === "fit"
      ? zoom === "fit"
        ? "Fit"
        : `${Math.round(zoom * 100)}%`
      : fixedViewport
        ? `${fixedViewport.width}×${fixedViewport.height}`
        : "Fit";
  const hasCollapsedActiveState = inspecting || annotating || paused || viewportActive || consoleOpen;
  const explicitZoomSize =
    zoom !== "fit" && frameDims.width > 0 && frameDims.height > 0
      ? { width: Math.round(frameDims.width * zoom), height: Math.round(frameDims.height * zoom) }
      : null;
  // In fit mode, give the preview exact integer CSS dimensions matching the frame when it fits
  // the pane so 2x HiDPI Retina pixels map 1:1 to display pixels with zero fractional softening.
  const frameStyle = useMemo<CSSProperties | undefined>(() => {
    if (explicitZoomSize) return explicitZoomSize;
    if (frameDims.width <= 0 || frameDims.height <= 0) return undefined;
    if (surfaceSize.width > 0 && surfaceSize.height > 0) {
      if (frameDims.width <= surfaceSize.width && frameDims.height <= surfaceSize.height) {
        return { width: frameDims.width, height: frameDims.height };
      }
      const scale = Math.min(surfaceSize.width / frameDims.width, surfaceSize.height / frameDims.height);
      return {
        width: Math.max(1, Math.floor(frameDims.width * scale)),
        height: Math.max(1, Math.floor(frameDims.height * scale)),
      };
    }
    return { aspectRatio: `${frameDims.width} / ${frameDims.height}` };
  }, [explicitZoomSize, frameDims.width, frameDims.height, surfaceSize.width, surfaceSize.height]);
  const hasExplicitFitRect = !explicitZoomSize && surfaceSize.width > 0 && surfaceSize.height > 0 && frameDims.width > 0 && frameDims.height > 0;
  const pageError = error ?? pageState?.error ?? null;

  return (
    <div
      className="@container flex h-full min-h-0 flex-col bg-card"
      data-testid={`browser-view-${page.id}`}
      onKeyDownCapture={onContainerKeyDown}
    >
      <form
        onSubmit={submit}
        className="@container/browser-toolbar flex h-11 shrink-0 items-center gap-1 border-b border-hairline bg-card px-2 @[460px]/browser-toolbar:gap-1.5 @[460px]/browser-toolbar:px-2.5"
      >
        <div className="flex shrink-0 items-center gap-0.5">
          <WithTooltip label="Back">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Back"
              disabled={busy != null || !canGoBack}
              onClick={() => void run("back", () => navigateBrowserPage(page.id, "back"))}
            >
              <ArrowLeft />
            </Button>
          </WithTooltip>
          <WithTooltip label="Forward">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Forward"
              disabled={busy != null || !canGoForward}
              onClick={() => void run("forward", () => navigateBrowserPage(page.id, "forward"))}
              className="@max-[460px]/browser-toolbar:hidden"
            >
              <ArrowRight />
            </Button>
          </WithTooltip>
          {isLoading ? (
            <WithTooltip label="Stop loading">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Stop loading"
                data-testid="browser-stop-button"
                onClick={() => void run("stop", () => navigateBrowserPage(page.id, "stop"))}
              >
                <X />
              </Button>
            </WithTooltip>
          ) : (
            <WithTooltip label="Reload (Shift+Click for hard reload)">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Reload"
                disabled={busy != null}
                onClick={(e) => {
                  const action = e.shiftKey ? "hardReload" : "reload";
                  void run(action, () => navigateBrowserPage(page.id, action));
                }}
              >
                <RotateCw />
              </Button>
            </WithTooltip>
          )}
        </div>

        <div
          data-testid="browser-address-bar"
          className="flex h-8 min-w-[140px] flex-1 items-center gap-1.5 rounded-full bg-well px-2.5 shadow-hairline focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40 @[460px]/browser-toolbar:gap-2 @[460px]/browser-toolbar:px-3"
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
              justFocusedAddressRef.current = true;
              event.currentTarget.select();
            }}
            onMouseUp={(event) => {
              if (justFocusedAddressRef.current) {
                justFocusedAddressRef.current = false;
                event.preventDefault();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDraft(effectiveUrl);
                setEditing(false);
                event.currentTarget.blur();
                surfaceRef.current?.focus({ preventScroll: true });
              }
            }}
            onBlur={() => {
              justFocusedAddressRef.current = false;
              setEditing(false);
            }}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-faint"
            placeholder="localhost:5173 or a URL"
          />
          {isArtifact && (
            <span className="hidden shrink-0 rounded-full bg-selected px-2 py-0.5 text-2xs font-medium text-foreground shadow-hairline @[460px]:inline-flex">
              Artifact
            </span>
          )}
        </div>

        {/* Viewport & Zoom Popover — wraps toolbar right controls so overflow can anchor it at <460px */}
        <Popover
          open={viewportOpen}
          onOpenChange={(next) => {
            if (!next) setAnchorViewportToOverflow(false);
            setViewportOpen(next);
          }}
        >
        {!isArtifact && (
          <>
            <WithTooltip label="Viewport size, zoom & stream quality">
              <PopoverTrigger asChild>
                <Button
                  ref={viewportTriggerRef}
                  type="button"
                  variant={viewportActive ? "secondary" : "ghost"}
                  size="xs"
                  aria-label="Viewport and zoom"
                  data-testid="browser-viewport-button"
                  onClick={() => setAnchorViewportToOverflow(false)}
                  className={cn(
                    "h-7 shrink-0 gap-1 rounded-full px-2 font-mono text-2xs tabular-nums @max-[460px]/browser-toolbar:hidden",
                    viewportActive && "bg-selected text-foreground shadow-hairline",
                  )}
                >
                  {viewportMode === "mobile" ? (
                    <Smartphone className="size-3.5" />
                  ) : viewportMode === "tablet" ? (
                    <Tablet className="size-3.5" />
                  ) : (
                    <Monitor className="size-3.5" />
                  )}
                  <span className="hidden @[640px]/browser-toolbar:inline">{viewportBadge}</span>
                </Button>
              </PopoverTrigger>
            </WithTooltip>
            <PopoverContent align="end" label="Viewport & display" className="w-72" data-testid="browser-viewport-popover">
              <div className="space-y-3 text-xs">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-foreground">Viewport</span>
                    {viewportMode !== "fit" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label="Rotate viewport"
                        aria-pressed={rotated}
                        data-testid="browser-viewport-rotate"
                        onClick={() => setRotated((r) => !r)}
                        className="h-6 gap-1 rounded-full px-2 text-2xs"
                      >
                        <RotateCw className="size-3" />
                        Rotate
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      aria-pressed={viewportMode === "fit"}
                      data-testid="browser-viewport-fit"
                      onClick={() => {
                        setViewportMode("fit");
                        setRotated(false);
                      }}
                      className={cn(
                        "flex h-7 items-center justify-center gap-1.5 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        viewportMode === "fit"
                          ? "border-accent/60 bg-selected text-foreground"
                          : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Monitor className="size-3.5" />
                      Fit pane
                    </button>
                    {VIEWPORT_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={viewportMode === preset.id}
                        data-testid={`browser-viewport-${preset.id}`}
                        onClick={() => {
                          setViewportMode(preset.id);
                          setRotated(false);
                        }}
                        className={cn(
                          "flex h-7 items-center justify-center gap-1.5 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          viewportMode === preset.id
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{preset.label}</span>
                        <span className="font-mono text-3xs text-faint tabular-nums">
                          {preset.width}×{preset.height}
                        </span>
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      aria-label="Custom width"
                      type="number"
                      min={200}
                      max={3840}
                      value={customWidth}
                      onChange={(e) => {
                        setCustomWidth(e.target.value);
                        setViewportMode("custom");
                      }}
                      data-testid="browser-viewport-custom-w"
                      className="h-7 w-full min-w-0 rounded-md border border-hairline bg-well px-2 font-mono text-2xs text-foreground outline-none focus:border-ring"
                    />
                    <span className="text-faint">×</span>
                    <input
                      aria-label="Custom height"
                      type="number"
                      min={200}
                      max={3840}
                      value={customHeight}
                      onChange={(e) => {
                        setCustomHeight(e.target.value);
                        setViewportMode("custom");
                      }}
                      data-testid="browser-viewport-custom-h"
                      className="h-7 w-full min-w-0 rounded-md border border-hairline bg-well px-2 font-mono text-2xs text-foreground outline-none focus:border-ring"
                    />
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-hairline pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-foreground">Zoom</span>
                    <div className="flex items-center gap-0.5">
                      <Button type="button" variant="ghost" size="icon-xs" aria-label="Zoom out" onClick={() => stepZoom(-1)}>
                        <ZoomOut className="size-3.5" />
                      </Button>
                      <Button type="button" variant="ghost" size="icon-xs" aria-label="Zoom in" onClick={() => stepZoom(1)}>
                        <ZoomIn className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="grid grid-cols-6 gap-1">
                    <button
                      type="button"
                      aria-pressed={zoom === "fit"}
                      data-testid="browser-zoom-fit"
                      onClick={() => setZoom("fit")}
                      className={cn(
                        "h-6 rounded-full border px-1 font-mono text-2xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        zoom === "fit"
                          ? "border-accent/60 bg-selected text-foreground"
                          : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Fit
                    </button>
                    {ZOOM_LEVELS.map((level) => (
                      <button
                        key={level}
                        type="button"
                        aria-pressed={zoom === level}
                        data-testid={`browser-zoom-${Math.round(level * 100)}`}
                        onClick={() => setZoom(level)}
                        className={cn(
                          "h-6 rounded-full border px-1 font-mono text-2xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          zoom === level
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {Math.round(level * 100)}%
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-hairline pt-2.5">
                  <span className="font-medium text-foreground">Stream quality</span>
                  <div className="grid grid-cols-2 gap-1">
                    {(["png", "jpeg"] as const).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        aria-pressed={streamFormat === fmt}
                        data-testid={`browser-format-${fmt}`}
                        onClick={() => setPreviewSettings(page.id, { format: fmt })}
                        className={cn(
                          "h-7 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          streamFormat === fmt
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {fmt === "png" ? "PNG (Crisp)" : "JPEG (Fast)"}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-hairline pt-2.5">
                  <span className="font-medium text-foreground">Theme emulation</span>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: "auto", label: "Auto" },
                        { id: "light", label: "Light" },
                        { id: "dark", label: "Dark" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={colorScheme === opt.id}
                        data-testid={`browser-emulate-theme-${opt.id}`}
                        onClick={() => setPreviewSettings(page.id, { colorScheme: opt.id })}
                        className={cn(
                          "flex h-7 items-center justify-center gap-1 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          colorScheme === opt.id
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.id === "light" && <Sun className="size-3" />}
                        {opt.id === "dark" && <Moon className="size-3" />}
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-hairline pt-2.5">
                  <span className="font-medium text-foreground">Network</span>
                  <div className="grid grid-cols-2 gap-1">
                    {(
                      [
                        { id: "online", label: "Online" },
                        { id: "fast3g", label: "Fast 3G" },
                        { id: "slow3g", label: "Slow 3G" },
                        { id: "offline", label: "Offline" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={networkPreset === opt.id}
                        data-testid={`browser-emulate-network-${opt.id}`}
                        onClick={() => setPreviewSettings(page.id, { networkPreset: opt.id })}
                        className={cn(
                          "h-7 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          networkPreset === opt.id
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-hairline pt-2.5">
                  <span className="font-medium text-foreground">CPU</span>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { rate: 1, label: "1×" },
                        { rate: 4, label: "4×" },
                        { rate: 6, label: "6×" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.rate}
                        type="button"
                        aria-pressed={cpuRate === opt.rate}
                        data-testid={`browser-emulate-cpu-${opt.rate}`}
                        onClick={() => setPreviewSettings(page.id, { cpuRate: opt.rate })}
                        className={cn(
                          "h-7 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                          cpuRate === opt.rate
                            ? "border-accent/60 bg-selected text-foreground"
                            : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </PopoverContent>
          </>
        )}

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
              "h-7 shrink-0 gap-1.5 rounded-full text-xs font-medium @max-[460px]/browser-toolbar:hidden",
              "px-2 @[640px]/browser-toolbar:px-2.5",
              inspecting ? "bg-selected text-foreground shadow-hairline" : "shadow-hairline",
            )}
          >
            <Crosshair className="size-3.5" />
            <span className="hidden @[640px]/browser-toolbar:inline">Inspect</span>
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
              "h-7 shrink-0 gap-1.5 rounded-full text-xs font-medium @max-[460px]/browser-toolbar:hidden",
              "px-2 @[640px]/browser-toolbar:px-2.5",
              annotating && "bg-selected text-foreground shadow-hairline",
            )}
          >
            <MessageSquarePlus className="size-3.5" />
            <span className="hidden @[640px]/browser-toolbar:inline">
              Notes{notes.length > 0 ? ` ${notes.length}` : ""}
            </span>
            {notes.length > 0 && <span className="@[640px]/browser-toolbar:hidden tabular-nums">{notes.length}</span>}
          </Button>
        </WithTooltip>

        {!isArtifact && (
          <WithTooltip label="Toggle Console & Network drawer">
            <Button
              type="button"
              variant={consoleOpen ? "secondary" : "ghost"}
              size="xs"
              aria-label="Console and network"
              aria-pressed={consoleOpen}
              onClick={() => setConsoleOpen((v) => !v)}
              data-testid="browser-console-button"
              className={cn(
                "h-7 shrink-0 gap-1 rounded-full text-xs font-medium @max-[460px]/browser-toolbar:hidden",
                "px-2 @[640px]/browser-toolbar:px-2.5",
                consoleOpen && "bg-selected text-foreground shadow-hairline",
              )}
            >
              <Terminal className="size-3.5" />
              <span className="hidden @[640px]/browser-toolbar:inline">Console</span>
              {consoleIssueCount > 0 && (
                <span
                  data-testid="browser-console-badge"
                  className={cn(
                    "inline-flex min-w-4 items-center justify-center rounded-full px-1 font-mono text-3xs font-semibold tabular-nums",
                    errorCount > 0
                      ? "bg-destructive/15 text-destructive"
                      : "bg-warning/15 text-warning",
                  )}
                >
                  {errorCount > 0 ? errorCount : warningCount}
                </span>
              )}
            </Button>
          </WithTooltip>
        )}

        {!isArtifact && (
          <WithTooltip label="Send screenshot to chat">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Send screenshot to chat"
              data-testid="browser-screenshot-button"
              disabled={!hasFrame || sendingScreenshot}
              onClick={() => void handleSendScreenshot()}
              className="@max-[780px]/browser-toolbar:hidden"
            >
              <Camera />
            </Button>
          </WithTooltip>
        )}

        <WithTooltip label={copiedUrl ? "Copied URL" : "Copy URL"}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={copiedUrl ? "Copied URL" : "Copy URL"}
            data-testid="browser-copy-url-button"
            disabled={!effectiveUrl}
            onClick={() => void handleCopyUrl()}
            className="@max-[780px]/browser-toolbar:hidden"
          >
            {copiedUrl ? <Check className="text-success" /> : <Copy />}
          </Button>
        </WithTooltip>

        <WithTooltip label={paused ? "Resume preview" : "Pause preview"}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={paused ? "Resume preview" : "Pause preview"}
            aria-pressed={paused}
            onClick={() => setPaused((v) => !v)}
            className="@max-[780px]/browser-toolbar:hidden"
          >
            {paused ? <Play /> : <Pause />}
          </Button>
        </WithTooltip>

        <WithTooltip label="Open in your browser">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open in browser"
            disabled={!/^https?:/i.test(page.url)}
            onClick={() => void openExternalWebUrl(page.url, { allowHttp: true }).catch((e) => setError(errorMessage(e)))}
            className="@max-[780px]/browser-toolbar:hidden"
          >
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
                  "relative shrink-0",
                  hasCollapsedActiveState && "bg-selected text-foreground",
                )}
              >
                <EllipsisVertical />
                {(notes.length > 0 || consoleIssueCount > 0) && (
                  <span
                    data-testid={notes.length > 0 ? "browser-overflow-notes-badge" : "browser-overflow-console-badge"}
                    className="absolute -top-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-destructive font-mono text-3xs font-semibold text-destructive-foreground tabular-nums @[460px]/browser-toolbar:hidden"
                  >
                    {notes.length > 0 ? notes.length : errorCount > 0 ? errorCount : warningCount}
                  </span>
                )}
              </Button>
            </DropdownMenuTrigger>
          </WithTooltip>
          <DropdownMenuContent
            align="end"
            className="min-w-48"
            data-testid="browser-toolbar-overflow-menu"
            onCloseAutoFocus={(event) => {
              if (pendingViewportOpenRef.current) {
                pendingViewportOpenRef.current = false;
                event.preventDefault();
              }
            }}
          >
            <DropdownMenuItem
              disabled={busy != null || !canGoForward}
              onSelect={() => void run("forward", () => navigateBrowserPage(page.id, "forward"))}
            >
              <ArrowRight /> Forward
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={busy != null}
              onSelect={() => void run("hardReload", () => navigateBrowserPage(page.id, "hardReload"))}
            >
              <RotateCw /> Hard reload
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {!isArtifact && (
              <DropdownMenuItem
                data-testid="browser-overflow-viewport"
                onSelect={() => openViewportPopover(true)}
              >
                <Monitor /> Viewport &amp; zoom ({viewportBadge})
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={toggleInspect}>
              <Crosshair /> {inspecting ? "Stop inspecting" : "Inspect elements"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={toggleAnnotate}>
              <MessageSquarePlus /> {annotating ? "Close notes" : `Notes${notes.length > 0 ? ` (${notes.length})` : ""}`}
            </DropdownMenuItem>
            {!isArtifact && (
              <DropdownMenuItem onSelect={() => setConsoleOpen((v) => !v)}>
                <Terminal /> {consoleOpen ? "Hide console" : `Console & network${consoleIssueCount > 0 ? ` (${consoleIssueCount})` : ""}`}
              </DropdownMenuItem>
            )}
            {!isArtifact && (
              <DropdownMenuItem disabled={!hasFrame || sendingScreenshot} onSelect={() => void handleSendScreenshot()}>
                <Camera /> Send screenshot to chat
              </DropdownMenuItem>
            )}
            {!isArtifact && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="browser-action-full-screenshot"
                  disabled={sendingFullScreenshot}
                  onSelect={() => void handleSendFullPageScreenshot()}
                >
                  <Camera /> Full-page screenshot to chat
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="browser-action-clear-site-data"
                  disabled={busy != null}
                  onSelect={handleClearSiteDataAndReload}
                >
                  <Trash2 /> Clear site data &amp; reload
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="browser-action-open-devtools"
                  disabled={busy != null}
                  onSelect={handleOpenDevTools}
                >
                  <Wrench /> Open DevTools
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!effectiveUrl} onSelect={() => void handleCopyUrl()}>
              {copiedUrl ? <Check /> : <Copy />} {copiedUrl ? "Copied URL" : "Copy URL"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setPaused((v) => !v)}>
              {paused ? <Play /> : <Pause />} {paused ? "Resume preview" : "Pause preview"}
            </DropdownMenuItem>
            {onOpenImport && (
              <DropdownMenuItem data-testid="browser-action-import-logins" onSelect={onOpenImport}>
                <KeyRound /> Import browser logins…
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={!/^https?:/i.test(page.url)}
              onSelect={() => void openExternalWebUrl(page.url, { allowHttp: true }).catch((e) => setError(errorMessage(e)))}
            >
              <ExternalLink /> Open in browser
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {anchorViewportToOverflow && (
          <RadixPopover.Anchor
            data-testid="browser-viewport-overflow-anchor"
            className="pointer-events-none h-8 w-0 shrink-0"
          />
        )}
        </Popover>
      </form>

      <div
        data-testid="browser-viewport-frame"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* Thin top loading progress bar */}
        {isLoading && !isArtifact && (
          <div
            data-testid="browser-loading-bar"
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden bg-accent/20"
          >
            <div className="h-full w-1/2 animate-pulse bg-accent" />
          </div>
        )}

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
          className={cn(
            "relative flex min-h-0 flex-1 items-start bg-well/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
            explicitZoomSize ? "overflow-auto scrollbar-thin" : "justify-center overflow-hidden",
            focused && interactive && "ring-1 ring-inset ring-accent/60",
          )}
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
            <div
              ref={frameBoxRef}
              data-testid="browser-frame-box"
              style={frameStyle}
              className={cn(
                "relative select-none",
                // Laid out at exact integer CSS pixels when fitting the pane (1:1 HiDPI physical alignment),
                // or explicitly zoomed / aspect-fitted without stretching.
                explicitZoomSize
                  ? "mx-auto max-w-none shrink-0"
                  : hasExplicitFitRect
                    ? "shrink-0"
                    : "h-full w-full",
                interactive ? "cursor-default" : "",
                !hasFrame && "hidden",
              )}
            >
              {/* Double-buffered ping-pong surfaces: opacity/zIndex are controlled imperatively by createBrowserFramePainter so React re-renders never flip buffers. */}
              <img
                ref={imgARef}
                decoding="async"
                alt={page.title ? `Preview of ${page.title}` : "Page preview"}
                className={cn(
                  "absolute inset-0 block h-full w-full select-none object-contain object-top will-change-transform",
                  explicitZoomSize && "mx-auto max-w-none",
                )}
                draggable={false}
              />
              <img
                ref={imgBRef}
                decoding="async"
                alt=""
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-0 block h-full w-full select-none object-contain object-top will-change-transform",
                  explicitZoomSize && "mx-auto max-w-none",
                )}
                draggable={false}
              />
            </div>
          )}
        </div>

        {findOpen && !isArtifact && (
          <div
            data-testid="browser-find-bar"
            role="search"
            aria-label="Find in page"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFind();
              }
            }}
            className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-lg border border-hairline bg-card/95 px-2 py-1 shadow-sheet backdrop-blur-sm"
          >
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => {
                const next = e.target.value;
                setFindQuery(next);
                void runFind(next, { forward: true, findNext: false, matchCase: findMatchCase });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (findQuery) {
                    void runFind(findQuery, { forward: !e.shiftKey, findNext: true, matchCase: findMatchCase });
                  }
                }
              }}
              placeholder="Find in page…"
              aria-label="Find in page"
              data-testid="browser-find-input"
              className="h-6 w-36 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
            />
            <span
              data-testid="browser-find-count"
              className="shrink-0 px-1 font-mono text-2xs text-muted-foreground tabular-nums"
            >
              {findResult.current} / {findResult.total}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant={findMatchCase ? "secondary" : "ghost"}
              aria-label="Match case"
              aria-pressed={findMatchCase}
              data-testid="browser-find-match-case"
              onClick={() => {
                const next = !findMatchCase;
                setFindMatchCase(next);
                if (findQuery) {
                  void runFind(findQuery, { forward: true, findNext: false, matchCase: next });
                }
              }}
              className="h-6 w-6 text-2xs font-medium"
            >
              Aa
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Previous match"
              data-testid="browser-find-prev"
              disabled={!findQuery}
              onClick={() => void runFind(findQuery, { forward: false, findNext: true, matchCase: findMatchCase })}
              className="h-6 w-6"
            >
              <ChevronUp className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Next match"
              data-testid="browser-find-next"
              disabled={!findQuery}
              onClick={() => void runFind(findQuery, { forward: true, findNext: true, matchCase: findMatchCase })}
              className="h-6 w-6"
            >
              <ChevronDown className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Close find bar"
              data-testid="browser-find-close"
              onClick={closeFind}
              className="h-6 w-6"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        )}

        {status && !annotating && !inspecting && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card/75 text-sm text-muted-foreground backdrop-blur-xs" role="status">
            <Globe className="size-6 text-faint" aria-hidden />
            <span>{status}</span>
            {(cast?.state === "error" || cast?.state === "ended") && !paused && (
              <Button size="xs" variant="outline" data-testid="browser-retry-button" onClick={retryScreencast}>
                Retry
              </Button>
            )}
            {paused && (
              <Button size="xs" variant="outline" data-testid="browser-resume-button" onClick={() => setPaused(false)}>
                <Play className="size-3" />
                Resume
              </Button>
            )}
          </div>
        )}

        {annotating && (
          <BrowserAnnotationOverlay
            pageId={page.id}
            pageUrl={effectiveUrl}
            pageSize={frozenSize.width ? frozenSize : pageSize.current}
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
            fiberOptions={fiberOptions}
            pageUrl={effectiveUrl}
            onEmitToPrompt={handleEmitVisualAnnotations}
            onReadStyles={
              isArtifact
                ? undefined
                : async (selector) => {
                    const res = await readBrowserComputedStyles(page.id, selector);
                    return res?.styles ?? null;
                  }
            }
            onPreviewStyle={
              isArtifact
                ? undefined
                : async (selector, styles) => {
                    await previewBrowserStyleTweak(page.id, selector, styles);
                  }
            }
            onClose={() => setInspecting(false)}
            compact={compact}
          />
        )}
      </div>

      {consoleOpen && !isArtifact && (
        <BrowserConsoleDrawer
          entries={consoleEntries}
          pageId={page.id}
          pageUrl={effectiveUrl}
          onClear={() => clearBrowserConsole(page.id)}
          onSendToChat={handleSendConsoleToChat}
          onClose={() => setConsoleOpen(false)}
        />
      )}

      <div className="flex h-7 shrink-0 items-center gap-2 border-t border-hairline bg-card px-3 text-2xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate" title={page.title || page.url}>
          {page.title || page.url}
        </span>
        {focused && interactive && (
          <span className="shrink-0 text-faint" data-testid="browser-focus-hint">
            {captureKeys ? "Shift+Esc to leave page" : "Enter to capture Tab · Tab to leave"}
          </span>
        )}
        {pageError && (
          <span role="alert" className="max-w-[40%] truncate text-destructive" title={pageError}>
            {pageError}
          </span>
        )}
        {!compact && frameDims.width > 0 && (
          <span className="shrink-0 font-mono text-faint tabular-nums" title="Viewport CSS dimensions and pixel ratio">
            {frameDims.width}×{frameDims.height} · {dpr}×
          </span>
        )}
        {!compact && (
          <span className="shrink-0 font-mono text-faint" title="Pass this id with --page to target the page from the CLI">
            {page.browserPageId}
          </span>
        )}
        {!isArtifact ? (
          <Popover open={profilePopoverOpen} onOpenChange={setProfilePopoverOpen}>
            <WithTooltip label={`Active profile: ${page.profileId} — switch or manage profiles`}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-testid="browser-profile-pill"
                  aria-label={`Switch browser profile (current: ${page.profileId})`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-selected hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <KeyRound className="size-2.5" aria-hidden />
                  <span>{page.profileId}</span>
                </button>
              </PopoverTrigger>
            </WithTooltip>
            <PopoverContent align="end" label="Browser profile" className="w-60" data-testid="browser-profile-popover">
              <div className="space-y-2 text-xs">
                <div className="font-medium text-foreground">Profiles</div>
                <div className="max-h-40 space-y-0.5 overflow-y-auto scrollbar-thin">
                  {mergedProfiles.map((profile) => {
                    const isCurrent = profile === page.profileId;
                    return (
                      <button
                        key={profile}
                        type="button"
                        data-testid={`browser-profile-option-${profile}`}
                        onClick={() => void handleSwitchProfile(profile)}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none transition-colors hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                          isCurrent ? "bg-selected font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span className="truncate">{profile}</span>
                        {isCurrent && <Check className="size-3.5 shrink-0 text-accent" aria-hidden />}
                      </button>
                    );
                  })}
                </div>
                <form
                  className="flex items-center gap-1 border-t border-hairline pt-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = newProfileName.trim();
                    if (!trimmed) return;
                    setNewProfileName("");
                    void handleSwitchProfile(trimmed);
                  }}
                >
                  <input
                    type="text"
                    value={newProfileName}
                    onChange={(e) => setNewProfileName(e.target.value)}
                    placeholder="New profile…"
                    aria-label="New profile name"
                    data-testid="browser-new-profile-input"
                    className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-card px-2 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
                  />
                  <Button
                    type="submit"
                    size="xs"
                    variant="secondary"
                    disabled={!newProfileName.trim() || switchingProfile}
                    data-testid="browser-new-profile-submit"
                    className="h-7 shrink-0 gap-1"
                  >
                    <Plus className="size-3" />
                    Open
                  </Button>
                </form>
                {onOpenImport && (
                  <div className="border-t border-hairline pt-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="browser-profile-import"
                      onClick={() => {
                        setProfilePopoverOpen(false);
                        onOpenImport();
                      }}
                      className="w-full justify-start gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                    >
                      <KeyRound className="size-3.5" aria-hidden />
                      <span>Import browser logins…</span>
                    </Button>
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>
        ) : (
          <span
            data-testid="browser-profile-pill"
            className="shrink-0 rounded-full bg-veil-raised px-2 py-0.5 text-2xs text-faint"
          >
            {page.profileId}
          </span>
        )}
      </div>
    </div>
  );
}
