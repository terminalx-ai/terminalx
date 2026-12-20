import { useSyncExternalStore } from "react";
import type { PageElement } from "@/lib/browserAnnotations";
import {
  normalizeElementAnnotationTarget,
  type ElementAnnotationTarget,
} from "@/lib/reactFiberAnnotator";
import * as tauriCore from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { decodeBinaryBrowserFrame } from "@/lib/browserFrameProtocol";
import type { ColorSchemeEmulation, CpuThrottleRate, NetworkThrottlePreset, PageInputEvent } from "@/lib/browserInput";
import { browser as browserApi, type BrowserImportResult as ApiBrowserImportResult, type BrowserPage } from "@/lib/api";

export interface BrowserImportResult extends ApiBrowserImportResult {
  skippedV20?: number;
  usedLiveCdp?: boolean;
}
import { clearSelectedBrowser, setSelectedBrowser } from "@/lib/terminal";
import { showPanelTab } from "@/lib/panelTab";

/**
 * The built-in browser's pages, mirrored from the backend page store. The
 * backend is the source of truth: it owns the agent-browser sessions and
 * reconciles with the Chromium window, and announces every change through
 * `browser_pages_changed`. Screencast frames are kept out of the React store
 * (a frame a second per page would re-render everything) and delivered to
 * the one view that asked for them.
 */
export type ScreencastState = "starting" | "live" | "ended" | "error";
export type ScreencastFormat = "png" | "jpeg";

export interface ScreencastViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  screenWidth?: number;
  screenHeight?: number;
}

export interface ScreencastOptions {
  viewport?: ScreencastViewport;
  format?: ScreencastFormat;
  quality?: number;
}

export interface BrowserPageState {
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string | null;
}

export interface BrowserConsoleEntry {
  /** Monotonic local sequence ID assigned on ingest for stable React keys. */
  id?: number;
  pageId: string;
  kind: "console" | "exception" | "network";
  level: "error" | "warning" | "info";
  text: string;
  url?: string | null;
  line?: number | null;
  status?: number | null;
  method?: string | null;
  durationMs?: number | null;
  startOffsetMs?: number | null;
  requestHeaders?: Record<string, string> | null;
  responseHeaders?: Record<string, string> | null;
  resourceType?: string | null;
  errorText?: string | null;
  timestamp: number;
}

export interface BrowserStorageItem {
  store: string;
  key: string;
  value: string;
}

export interface BrowserMetaTag {
  name: string;
  content: string;
}

export interface BrowserInspectSnapshot {
  url: string;
  title: string;
  localStorageCount: number;
  sessionStorageCount: number;
  storageItems: BrowserStorageItem[];
  metaTags: BrowserMetaTag[];
}

export const MAX_CONSOLE_ENTRIES = 250;

interface PreviewSettings {
  format: ScreencastFormat;
  colorScheme: ColorSchemeEmulation;
  networkPreset: NetworkThrottlePreset;
  cpuRate?: CpuThrottleRate;
}

export interface BrowserState {
  loaded: boolean;
  pages: BrowserPage[];
  screencast: Record<string, { state: ScreencastState; message?: string; format?: ScreencastFormat }>;
  /** Selections belong to the page, including while its stream is starting or between views. */
  previewSettings: Record<string, Partial<PreviewSettings>>;
  pageState: Record<string, BrowserPageState>;
  consoleEntries: Record<string, BrowserConsoleEntry[]>;
  /** Browser page IDs opened inside the Right Panel (kept out of the main chat tab strip). */
  panelPageIds: ReadonlySet<string>;
  /** Most recent page explicitly focused in the Right Panel via CLI/MCP (`browser_ui_focus`). */
  focusedPanelPageId: string | null;
  focusedPanelSeq: number;
}

export interface Frame {
  /** Base64 image data for legacy `browser_frame` events; empty string `""` for binary `Channel` frames. */
  data: string;
  /** Zero-copy raw JPEG/PNG bytes from the binary `Channel` transport. */
  bytes?: Uint8Array;
  seq?: number;
  isHiDpiStill?: boolean;
  format?: ScreencastFormat;
  width: number;
  height: number;
  pageScaleFactor?: number;
  offsetTop?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

const PANEL_PAGE_IDS_KEY = "terminalx.browser.panelPageIds";

function readSavedPanelPageIds(): Set<string> {
  try {
    const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(PANEL_PAGE_IDS_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is string => typeof v === "string" && v.length > 0));
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function savePanelPageIds(ids: ReadonlySet<string>) {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(PANEL_PAGE_IDS_KEY, JSON.stringify([...ids]));
    }
  } catch {
    // ignore storage errors
  }
}

let state: BrowserState = {
  loaded: false,
  pages: [],
  screencast: {},
  previewSettings: {},
  pageState: {},
  consoleEntries: {},
  panelPageIds: readSavedPanelPageIds(),
  focusedPanelPageId: null,
  focusedPanelSeq: 0,
};
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function set(patch: Partial<BrowserState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useBrowser(): BrowserState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

/**
 * Subscribe to a fine-grained slice of the browser store. Uses `Object.is`
 * snapshot comparison via `useSyncExternalStore` so updates to unrelated pages
 * or slices cause zero re-renders.
 */
export function useBrowserSelector<T>(selector: (state: BrowserState) => T): T {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => selector(state),
    () => selector(state),
  );
}

export function getBrowserState(): BrowserState {
  return state;
}

export function setPreviewSettings(pageId: string, patch: Partial<PreviewSettings>) {
  const settings = { ...state.previewSettings[pageId], ...patch };
  set({ previewSettings: { ...state.previewSettings, [pageId]: settings } });
}

/** Whether a browser page belongs to the Right Panel rather than the main session tab strip. */
export function isPanelBrowserPage(pageId: string): boolean {
  return state.panelPageIds.has(pageId);
}

/** Mark a browser page as owned by the Right Panel so it stays out of the main chat tab strip. */
export function markPanelBrowserPage(pageId: string) {
  if (!pageId || state.panelPageIds.has(pageId)) return;
  const next = new Set(state.panelPageIds);
  next.add(pageId);
  savePanelPageIds(next);
  set({ panelPageIds: next });
}

/**
 * Mark a page as the Right Panel's and ask the panel to show it: a page opened
 * or focused from outside the panel wins over the page the reader picked
 * there earlier, until the reader picks again.
 */
function showPanelBrowserPage(pageId: string) {
  const next = new Set(state.panelPageIds);
  next.add(pageId);
  savePanelPageIds(next);
  set({
    panelPageIds: next,
    focusedPanelPageId: pageId,
    focusedPanelSeq: state.focusedPanelSeq + 1,
  });
}

function unmarkPanelBrowserPage(pageId: string) {
  if (!pageId || !state.panelPageIds.has(pageId)) return;
  const next = new Set(state.panelPageIds);
  next.delete(pageId);
  savePanelPageIds(next);
  set({ panelPageIds: next });
}

/**
 * Pages of one workspace. The backend stores canonical paths; a session's cwd
 * is normally already canonical, and a path that resolved differently on the
 * backend still matches by its trailing segments.
 */
export function pagesFor(pages: BrowserPage[], cwd: string): BrowserPage[] {
  return pages.filter((page) => page.workspacePath != null && sameWorkspace(page.workspacePath, cwd));
}

export function sameWorkspace(a: string, b: string): boolean {
  if (a === b) return true;
  const normalize = (p: string) =>
    p
      .replace(/^\\\\\?\\/, "")
      .replace(/^\/\/\?\//, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .replace(/^\/private(?=\/)/, "")
      .replace(/^([A-Za-z]):(?=\/|$)/, (_, drive: string) => `${drive.toLowerCase()}:`);
  return normalize(a) === normalize(b);
}

const frameListeners = new Map<string, Set<(frame: Frame) => void>>();
const lastFrames = new Map<string, Frame>();
const channelTokens = new Map<string, string>();
let channelSeq = 0;

function deliverFrame(pageId: string, frame: Frame) {
  const subs = frameListeners.get(pageId);
  const prev = lastFrames.get(pageId);
  lastFrames.set(pageId, frame);
  if (subs && subs.size > 0) {
    for (const cb of subs) cb(frame);
  } else if (prev?.seq != null) {
    ackBrowserFrame(pageId, prev.seq);
  }
}

function attachBinaryChannel(pageId: string) {
  const TauriChannel = "Channel" in tauriCore ? tauriCore.Channel : undefined;
  if (typeof TauriChannel !== "function") return;
  let channel: InstanceType<typeof tauriCore.Channel<ArrayBuffer>>;
  try {
    channel = new TauriChannel<ArrayBuffer>();
  } catch {
    return;
  }
  const token = `bf-${++channelSeq}`;
  channelTokens.set(pageId, token);
  channel.onmessage = (buffer: ArrayBuffer) => {
    if (channelTokens.get(pageId) !== token) return;
    const decoded = decodeBinaryBrowserFrame(buffer);
    if (!decoded) return;
    const frame: Frame = {
      data: "",
      bytes: decoded.bytes,
      seq: decoded.seq,
      isHiDpiStill: decoded.isHiDpiStill,
      format: decoded.format,
      width: decoded.width,
      height: decoded.height,
      ...(decoded.pageScaleFactor != null ? { pageScaleFactor: decoded.pageScaleFactor } : {}),
      ...(decoded.offsetTop != null ? { offsetTop: decoded.offsetTop } : {}),
      ...(decoded.scrollOffsetX != null ? { scrollOffsetX: decoded.scrollOffsetX } : {}),
      ...(decoded.scrollOffsetY != null ? { scrollOffsetY: decoded.scrollOffsetY } : {}),
    };
    deliverFrame(pageId, frame);
  };
  try {
    const call = tauriCore.invoke("browser_screencast_attach", { pageId, token, channel });
    if (call && typeof (call as Promise<unknown>).catch === "function") {
      void (call as Promise<unknown>).catch(() => {
        if (channelTokens.get(pageId) === token) {
          channelTokens.delete(pageId);
        }
      });
    }
  } catch {
    if (channelTokens.get(pageId) === token) {
      channelTokens.delete(pageId);
    }
  }
}

/** Acknowledge a painted or superseded binary screencast frame for flow control. */
export function ackBrowserFrame(pageId: string, seq: number): void {
  const token = channelTokens.get(pageId);
  if (!token) return;
  try {
    const call = tauriCore.invoke("browser_screencast_ack", { pageId, token, seq });
    if (call && typeof (call as Promise<unknown>).catch === "function") {
      void (call as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // ignore outside webview
  }
}

function detachBinaryChannel(pageId: string) {
  const token = channelTokens.get(pageId);
  if (!token) return;
  channelTokens.delete(pageId);
  try {
    const call = tauriCore.invoke("browser_screencast_detach", { pageId, token });
    if (call && typeof (call as Promise<unknown>).catch === "function") {
      void (call as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // ignore outside webview
  }
}

export function subscribeFrames(pageId: string, cb: (frame: Frame) => void): () => void {
  let set = frameListeners.get(pageId);
  if (!set) frameListeners.set(pageId, (set = new Set()));
  set.add(cb);
  const last = lastFrames.get(pageId);
  if (last) cb(last);
  return () => {
    set?.delete(cb);
    if (set && set.size === 0) frameListeners.delete(pageId);
  };
}

export function lastFrame(pageId: string): Frame | undefined {
  return lastFrames.get(pageId);
}

let consoleEntrySeq = 0;

/** Append a console/exception/network entry to a page's bounded ring buffer (max 250). */
export function recordConsoleEntry(entry: BrowserConsoleEntry): void {
  if (!entry || !entry.pageId) return;
  const stamped: BrowserConsoleEntry =
    typeof entry.id === "number" ? entry : { ...entry, id: ++consoleEntrySeq };
  const prev = state.consoleEntries[entry.pageId] ?? [];
  const next = prev.length >= MAX_CONSOLE_ENTRIES
    ? [...prev.slice(prev.length - MAX_CONSOLE_ENTRIES + 1), stamped]
    : [...prev, stamped];
  set({
    consoleEntries: {
      ...state.consoleEntries,
      [entry.pageId]: next,
    },
  });
}

/** Clear all recorded console and network entries for a page. */
export function clearBrowserConsole(pageId: string): void {
  if (!state.consoleEntries[pageId]?.length) return;
  const consoleEntries = { ...state.consoleEntries };
  delete consoleEntries[pageId];
  set({ consoleEntries });
}

export function getBrowserConsoleEntries(pageId: string): BrowserConsoleEntry[] {
  return state.consoleEntries[pageId] ?? [];
}

function receivePages(pages: BrowserPage[]) {
  const prevIds = new Set(state.pages.map((page) => page.id));
  const ids = new Set(pages.map((page) => page.id));
  const screencast = { ...state.screencast };
  for (const id of Object.keys(screencast)) if (!ids.has(id)) delete screencast[id];
  const previewSettings = { ...state.previewSettings };
  for (const id of Object.keys(previewSettings)) if (!ids.has(id)) delete previewSettings[id];
  const pageState = { ...state.pageState };
  for (const id of Object.keys(pageState)) if (!ids.has(id)) delete pageState[id];
  const consoleEntries = { ...state.consoleEntries };
  for (const id of Object.keys(consoleEntries)) if (!ids.has(id)) delete consoleEntries[id];
  for (const id of [...lastFrames.keys()]) if (!ids.has(id)) lastFrames.delete(id);
  for (const id of [...channelTokens.keys()]) if (!ids.has(id)) detachBinaryChannel(id);
  let panelPageIds = state.panelPageIds;
  if (panelPageIds.size > 0) {
    let changed = false;
    const nextPanel = new Set<string>();
    for (const id of panelPageIds) {
      // Keep any page still open, or newly marked before its first `browser_pages_changed` arrives.
      if (ids.has(id) || !prevIds.has(id)) nextPanel.add(id);
      else changed = true;
    }
    // Keep `target="_blank"` / popup pages opened from a Right-Panel browser inside the
    // Right Panel so they do not duplicate into the main composer tab strip.
    for (const page of pages) {
      if (prevIds.has(page.id) || nextPanel.has(page.id) || !page.workspacePath) continue;
      const ws = page.workspacePath;
      const prevInWorkspace = state.pages.filter((p) => p.workspacePath != null && sameWorkspace(p.workspacePath, ws));
      const hasPanelSibling = prevInWorkspace.some((p) => panelPageIds.has(p.id));
      const hasCenterSibling = prevInWorkspace.some((p) => !panelPageIds.has(p.id));
      if (hasPanelSibling && !hasCenterSibling) {
        nextPanel.add(page.id);
        changed = true;
      }
    }
    if (changed) {
      panelPageIds = nextPanel;
      savePanelPageIds(panelPageIds);
    }
  }
  set({ loaded: true, pages, screencast, previewSettings, pageState, consoleEntries, panelPageIds });
}

let booted: Promise<void> | null = null;
export function bootBrowser(): Promise<void> {
  return (booted ??= boot());
}

async function boot() {
  try {
    receivePages(await browserApi.pages());
  } catch {
    set({ loaded: true });
  }
  try {
    await listen<{ pages: BrowserPage[] }>("browser_pages_changed", (e) => receivePages(e.payload.pages));
    await listen<{
      pageId: string;
      data: string;
      format?: ScreencastFormat;
      width: number;
      height: number;
      pageScaleFactor?: number;
      offsetTop?: number;
      scrollOffsetX?: number;
      scrollOffsetY?: number;
    }>("browser_frame", (e) => {
      const { pageId, data, format, width, height, pageScaleFactor, offsetTop, scrollOffsetX, scrollOffsetY } = e.payload;
      const frame: Frame = {
        data,
        ...(format ? { format } : {}),
        width,
        height,
        ...(pageScaleFactor != null ? { pageScaleFactor } : {}),
        ...(offsetTop != null ? { offsetTop } : {}),
        ...(scrollOffsetX != null ? { scrollOffsetX } : {}),
        ...(scrollOffsetY != null ? { scrollOffsetY } : {}),
      };
      deliverFrame(pageId, frame);
    });
    await listen<{ pageId: string; state: ScreencastState; message?: string }>("browser_screencast_state", (e) => {
      const { pageId, state: next, message } = e.payload;
      set({ screencast: { ...state.screencast, [pageId]: { ...state.screencast[pageId], state: next, message } } });
    });
    await listen<{ pageId: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string | null }>("browser_page_state", (e) => {
      const { pageId, loading, canGoBack, canGoForward, error } = e.payload;
      set({
        pageState: {
          ...state.pageState,
          [pageId]: { loading: Boolean(loading), canGoBack: Boolean(canGoBack), canGoForward: Boolean(canGoForward), error: error ?? null },
        },
      });
    });
    await listen<BrowserConsoleEntry>("browser_console_entry", (e) => {
      recordConsoleEntry(e.payload);
    });
    await listen<{ sessionId?: string | null; pageId?: string | null; url?: string | null }>("browser_ui_focus", (e) => {
      const pageId = e.payload.pageId ?? null;
      if (pageId) showPanelBrowserPage(pageId);
      showPanelTab("browser");
      void refreshBrowserPages().catch(() => {});
    });
  } catch {
    /* outside a webview */
  }
}

export async function refreshBrowserPages() {
  receivePages(await browserApi.pages());
}

/** Open a page in the workspace's Right Sidebar browser panel (never as a center chat tab). */
export async function openBrowserTab(
  _sessionId: string,
  cwd: string,
  url?: string | null,
  profile?: string | null,
): Promise<string> {
  await bootBrowser();
  const opened = await browserApi.openTab(cwd, url ?? null, profile ?? null);
  showPanelBrowserPage(opened.browserPageId);
  showPanelTab("browser");
  await refreshBrowserPages().catch(() => undefined);
  return opened.browserPageId;
}

/**
 * Open a page in the workspace's browser without making it the session's
 * shown tab. With `showInPanel`, the side panel's browser also switches to it;
 * otherwise the panel keeps the page it shows (a split pane's preview, for one).
 */
export async function openBrowserPage(
  cwd: string,
  url?: string | null,
  { showInPanel = false, profile = null }: { showInPanel?: boolean; profile?: string | null } = {},
): Promise<string> {
  await bootBrowser();
  const opened = await browserApi.openTab(cwd, url ?? null, profile ?? null);
  if (showInPanel) showPanelBrowserPage(opened.browserPageId);
  else markPanelBrowserPage(opened.browserPageId);
  await refreshBrowserPages().catch(() => undefined);
  return opened.browserPageId;
}

/**
 * Make a page its workspace's active one, the page an agent's unqualified
 * browser commands act on, without raising the Chromium window or changing
 * the session's shown tab: what the reader picks beside the chat is what the
 * agent means by "the page".
 */
export async function focusBrowserPage(pageId: string) {
  await browserApi.activatePage(pageId, false);
}

export async function closeBrowserPage(sessionId: string, pageId: string) {
  clearSelectedBrowser(sessionId, pageId);
  await browserApi.closePage(pageId);
}

/** Select a page in the app; `focus` also raises its Chromium window. */
export async function activateBrowserPage(sessionId: string, pageId: string, focus = false) {
  unmarkPanelBrowserPage(pageId);
  setSelectedBrowser(sessionId, pageId);
  await browserApi.activatePage(pageId, focus).catch((error) => console.error("browser activate failed", error));
}

export async function navigateBrowserPage(
  pageId: string,
  action: "goto" | "back" | "forward" | "reload" | "hardReload" | "stop",
  url?: string | null,
) {
  if (action === "hardReload" || action === "stop") {
    return tauriCore.invoke("browser_navigate", { pageId, action, url: null });
  }
  return browserApi.navigate(pageId, action, url ?? null);
}

export async function setScreencast(pageId: string, live: boolean, options?: ScreencastOptions) {
  if (live) {
    // State events omit the format. Keep the format sent to this stream separate
    // from the user's selection, which can change before the first live event.
    const next = state.screencast[pageId]?.state === "live" ? "live" : "starting";
    set({ screencast: { ...state.screencast, [pageId]: { state: next, format: options?.format ?? "png" } } });
  }
  try {
    if (options && (options.viewport || options.format || options.quality != null)) {
      await tauriCore.invoke("browser_screencast", {
        pageId,
        live,
        viewport: options.viewport ?? null,
        format: options.format ?? null,
        quality: options.quality ?? null,
      });
    } else {
      await browserApi.screencast(pageId, live);
    }
    if (!live) set({ screencast: { ...state.screencast, [pageId]: { state: "ended" } } });
  } catch (error) {
    set({ screencast: { ...state.screencast, [pageId]: { state: "error", message: error instanceof Error ? error.message : String(error) } } });
  }
}

const watchers = new Map<string, number>();
const pendingStops = new Map<string, ReturnType<typeof setTimeout>>();
const lastWatchOptionsKey = new Map<string, string>();
/** How long a stream outlives its last view: a view remounting (React's development double mount, a page moving between a tab and the panel) keeps it. */
const STOP_GRACE_MS = 400;

function serializeScreencastOptions(options?: ScreencastOptions): string {
  if (!options) return "";
  return JSON.stringify({
    viewport: options.viewport ?? null,
    format: options.format ?? null,
    quality: options.quality ?? null,
  });
}

/**
 * Keep a page's preview streaming while anything shows it. A page can be in
 * view twice (a tab and the side panel); the stream starts with the first
 * view and stops a moment after the last, so closing one never freezes the
 * other, and a view that remounts finds its stream still running. Stopping
 * and starting at once raced in the backend (a start that saw the old stream
 * still live did nothing, then the stop ended it).
 */
export function watchScreencast(pageId: string, options?: ScreencastOptions): () => void {
  const pending = pendingStops.get(pageId);
  if (pending) {
    clearTimeout(pending);
    pendingStops.delete(pageId);
  }
  const count = watchers.get(pageId) ?? 0;
  watchers.set(pageId, count + 1);
  const optionsKey = serializeScreencastOptions(options);
  const prevKey = lastWatchOptionsKey.get(pageId) ?? "";
  if (count === 0 && (!pending || (optionsKey !== "" && optionsKey !== prevKey))) {
    lastWatchOptionsKey.set(pageId, optionsKey);
    if (!pending) attachBinaryChannel(pageId);
    void setScreencast(pageId, true, options);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (watchers.get(pageId) ?? 1) - 1;
    if (left > 0) {
      watchers.set(pageId, left);
      return;
    }
    watchers.delete(pageId);
    pendingStops.set(
      pageId,
      setTimeout(() => {
        pendingStops.delete(pageId);
        if (!watchers.has(pageId)) {
          lastWatchOptionsKey.delete(pageId);
          detachBinaryChannel(pageId);
          lastFrames.delete(pageId);
          void setScreencast(pageId, false);
        }
      }, STOP_GRACE_MS),
    );
  };
}

/** Whether anything shows the page now. */
export function isWatched(pageId: string): boolean {
  return watchers.has(pageId);
}

/** Replay the reader's input in a page whose preview is live, in order. */
export async function sendPageInput(pageId: string, events: PageInputEvent[]) {
  if (!events.length) return;
  await tauriCore.invoke("browser_input", { pageId, events });
}

/** Resolve a concise CSS selector at `(x, y)` CSS pixels on the live page (PRO-250). */
export async function elementAtPagePoint(pageId: string, x: number, y: number): Promise<string | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  try {
    const result = await tauriCore.invoke<string | null>("browser_element_at", { pageId, x, y });
    return typeof result === "string" && result.trim() ? result.trim() : null;
  } catch {
    return null;
  }
}

/** The element at `(x, y)` CSS pixels on the live page, for the annotation overlay's Element tool (7.6). */
export async function elementInfoAtPagePoint(pageId: string, x: number, y: number, full = true): Promise<PageElement | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  try {
    // While hovering only where it is and its selector are needed: its HTML is not read.
    const result = await tauriCore.invoke<PageElement | null>("browser_element_info", { pageId, x, y, full });
    return result && typeof result.tag === "string" && result.rect ? result : null;
  } catch {
    return null;
  }
}

/**
 * Inspect the element at `(x, y)` CSS pixels on the live page via CDP
 * `Runtime.evaluate`, returning React 18/19 Fiber component name, source
 * `file:line`, owner stack, ARIA role/name, selector, and bounding rect.
 */
export async function inspectElementAtPagePoint(
  pageId: string,
  x: number,
  y: number,
  options?: { stripPathPrefix?: string | null },
): Promise<ElementAnnotationTarget | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  try {
    const result = await tauriCore.invoke<unknown>("browser_inspect_element", {
      pageId,
      x,
      y,
      stripPathPrefix: options?.stripPathPrefix ?? null,
    });
    return normalizeElementAnnotationTarget(result);
  } catch {
    return null;
  }
}

/** Capture a full scrolling PNG screenshot of the live page (base64 PNG). */
export async function captureFullPageScreenshot(pageId: string): Promise<string> {
  return tauriCore.invoke<string>("browser_full_screenshot", { pageId });
}

/** Clear cookies, storage, and cache for the live page's origin. */
export async function clearBrowserSiteData(pageId: string): Promise<void> {
  await tauriCore.invoke("browser_clear_site_data", { pageId });
}

/** Resolve the live DevTools inspector URL for the page. */
export async function getBrowserDevtoolsUrl(pageId: string): Promise<string> {
  return tauriCore.invoke<string>("browser_devtools_url", { pageId });
}

export interface BrowserComputedStylesResult {
  selector: string;
  styles: Record<string, string>;
}

/** Read computed styles for a selector on a live browser page. */
export async function readBrowserComputedStyles(
  pageId: string,
  selector: string,
): Promise<BrowserComputedStylesResult | null> {
  if (!selector.trim()) return null;
  return tauriCore.invoke<BrowserComputedStylesResult | null>("browser_read_computed_styles", {
    pageId,
    selector,
  });
}

/** Preview live inline CSS style overrides for a selector on a live browser page. */
export async function previewBrowserStyleTweak(
  pageId: string,
  selector: string,
  styles: Record<string, string>,
): Promise<void> {
  if (!selector.trim()) return;
  await tauriCore.invoke("browser_preview_style_tweak", { pageId, selector, styles });
}

/** Read a live page's URL, title, storage key-values, and meta tags. */
export async function inspectBrowserSnapshot(pageId: string): Promise<BrowserInspectSnapshot> {
  return tauriCore.invoke<BrowserInspectSnapshot>("browser_inspect_snapshot", { pageId });
}

/** Read the live page's selected text (and optionally delete it when `cut` is true). */
export async function copyBrowserSelection(pageId: string, cut = false): Promise<string> {
  const result = await tauriCore.invoke<string | null>("browser_copy_selection", { pageId, cut });
  return typeof result === "string" ? result : "";
}

/** Insert text into the live page's focused element via CDP `Input.insertText`. */
export async function pasteBrowserText(pageId: string, text: string): Promise<void> {
  if (!text) return;
  await tauriCore.invoke("browser_paste_text", { pageId, text });
}

/** Search for text in a live browser page and return match counts. */
export async function findInBrowserPage(
  pageId: string,
  query: string,
  options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
): Promise<{ total: number; current: number }> {
  const result = await tauriCore.invoke<{ total: number; current: number }>("browser_find_in_page", {
    pageId,
    query,
    forward: options?.forward,
    findNext: options?.findNext,
    matchCase: options?.matchCase,
  });
  return {
    total: typeof result?.total === "number" ? result.total : 0,
    current: typeof result?.current === "number" ? result.current : 0,
  };
}

/** Clear active in-page find highlights on a live browser page. */
export async function clearBrowserFind(pageId: string): Promise<void> {
  await tauriCore.invoke("browser_clear_find", { pageId });
}

/** List available browser profile IDs, falling back to `["default"]` outside Tauri. */
export async function listBrowserProfiles(): Promise<string[]> {
  try {
    const profiles = await tauriCore.invoke<string[]>("browser_list_profiles");
    if (Array.isArray(profiles) && profiles.length > 0) return profiles;
  } catch {
    // Fallback in non-Tauri / mock environments
  }
  return ["default"];
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
