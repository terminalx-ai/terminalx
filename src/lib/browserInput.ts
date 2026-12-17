/**
 * The reader's input on a page preview, as the DevTools `Input.*` commands
 * that replay it in the page. Pure: the view measures, this translates.
 */

export type BrowserInputMethod =
  | "Input.dispatchMouseEvent"
  | "Input.dispatchKeyEvent"
  | "Input.insertText"
  | "Emulation.setDeviceMetricsOverride"
  | "Emulation.clearDeviceMetricsOverride"
  | "Emulation.setTouchEmulationEnabled"
  | "Emulation.setFocusEmulationEnabled"
  | "Emulation.setEmulatedMedia"
  | "Emulation.setCPUThrottlingRate"
  | "Network.emulateNetworkConditions";

export interface PageInputEvent {
  method: BrowserInputMethod;
  params: Record<string, unknown>;
}

export type ViewportPresetId = "fit" | "desktop" | "tablet" | "mobile" | "custom";

export interface ViewportPreset {
  id: Exclude<ViewportPresetId, "fit" | "custom">;
  label: string;
  width: number;
  height: number;
  mobile: boolean;
}

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "desktop", label: "Desktop", width: 1440, height: 900, mobile: false },
  { id: "tablet", label: "Tablet", width: 768, height: 1024, mobile: true },
  { id: "mobile", label: "Mobile", width: 390, height: 844, mobile: true },
] as const;

export const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5] as const;
export type ZoomMode = "fit" | (typeof ZOOM_LEVELS)[number];
export type ZoomLevel = ZoomMode;

/**
 * Step cleanly through `ZOOM_LEVELS` on wheel/pinch zoom (treating `"fit"` as `1`).
 * Negative `deltaY` zooms in; positive `deltaY` zooms out; `0` leaves zoom unchanged.
 */
export function stepBrowserZoom(currentZoom: ZoomLevel, deltaY: number): ZoomLevel {
  if (deltaY === 0) return currentZoom;
  const dir = deltaY < 0 ? 1 : -1;
  const current = currentZoom === "fit" ? 1 : currentZoom;
  const idx = ZOOM_LEVELS.findIndex((z) => z >= current - 0.001);
  const baseIdx = idx === -1 ? ZOOM_LEVELS.length - 1 : idx;
  const nextIdx = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, baseIdx + dir));
  return ZOOM_LEVELS[nextIdx];
}

/**
 * Normalize a user-typed browser address:
 * - Preserves explicit schemes (`http://`, `https://`, `artifact://`, `about:`, `file://`, `data:`)
 * - Bare `:3000` -> `http://localhost:3000`
 * - `localhost`, `*.localhost`, `127.0.0.1`, `0.0.0.0`, `[::1]` -> `http://...`
 * - Other hostnames -> `https://...`
 */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  if (/^(about|data|blob|javascript):/i.test(trimmed)) return trimmed;
  if (/^:\d+(\/|$)/.test(trimmed)) return `http://localhost${trimmed}`;
  const lower = trimmed.toLowerCase();
  if (
    /^localhost(?::\d+)?(?:\/|$|\?|#)/.test(lower) ||
    /^[a-z0-9-]+\.localhost(?::\d+)?(?:\/|$|\?|#)/.test(lower) ||
    /^127\.0\.0\.1(?::\d+)?(?:\/|$|\?|#)/.test(lower) ||
    /^0\.0\.0\.0(?::\d+)?(?:\/|$|\?|#)/.test(lower) ||
    /^\[::1\](?::\d+)?(?:\/|$|\?|#)/.test(lower)
  ) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

type Modifiers = { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

/** DevTools' modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function modifiersOf(e: Modifiers): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Where a frame is drawn in an image box that fits it whole (`object-contain`,
 * centred across, at the top): a frame of another shape than the box, as
 * while a resize settles or in fixed-preset mode, leaves bands beside or under it.
 */
export function drawnArea(box: RectBox, page: { width: number; height: number }, align: "top" | "center" = "top"): RectBox {
  if (box.width <= 0 || box.height <= 0 || page.width <= 0 || page.height <= 0) {
    return { left: box.left, top: box.top, width: Math.max(0, box.width), height: Math.max(0, box.height) };
  }
  const scale = Math.min(box.width / Math.max(page.width, 1), box.height / Math.max(page.height, 1));
  const width = page.width * scale;
  const height = page.height * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: align === "center" ? box.top + (box.height - height) / 2 : box.top,
    width,
    height,
  };
}

/**
 * A point on the preview image in the page's own CSS pixels, through where the
 * frame is drawn in it. Returns `null` when the pointer lies in a letterbox
 * margin outside `drawnArea` unless `{ clamp: true }` is requested (e.g. while
 * dragging past an edge).
 */
export function toPagePoint(
  clientX: number,
  clientY: number,
  box: RectBox,
  page: { width: number; height: number },
  options?: { clamp?: boolean; align?: "top" | "center" },
): { x: number; y: number } | null {
  const area = drawnArea(box, page, options?.align ?? "top");
  if (area.width <= 0 || area.height <= 0) return null;
  if (
    !options?.clamp &&
    (clientX < area.left || clientX > area.left + area.width || clientY < area.top || clientY > area.top + area.height)
  ) {
    return null;
  }
  const x = ((clientX - area.left) / area.width) * page.width;
  const y = ((clientY - area.top) / area.height) * page.height;
  return { x: Math.max(0, Math.min(page.width, x)), y: Math.max(0, Math.min(page.height, y)) };
}

/** Map a page-space CSS rect back into client viewport coordinates through `drawnArea`. */
export function pageRectToViewportRect(
  rect: { x: number; y: number; width: number; height: number },
  box: RectBox,
  page: { width: number; height: number },
  align: "top" | "center" = "top",
): { x: number; y: number; width: number; height: number } {
  const area = drawnArea(box, page, align);
  const scaleX = area.width / Math.max(page.width, 1);
  const scaleY = area.height / Math.max(page.height, 1);
  return {
    x: area.left + rect.x * scaleX,
    y: area.top + rect.y * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

/** Presses this close in time and place are one double (or triple) click. */
export const MULTI_CLICK_MS = 500;
export const MULTI_CLICK_PX = 4;

/**
 * Counts a press into a run of clicks. Pointer events carry no click count
 * (their `detail` is 0), so a double click is counted here from the last press.
 */
export function nextClickCount(last: { at: number; x: number; y: number; button: number; count: number } | null, press: { at: number; x: number; y: number; button: number }): number {
  if (!last || last.button !== press.button || press.at - last.at > MULTI_CLICK_MS) return 1;
  if (Math.abs(press.x - last.x) > MULTI_CLICK_PX || Math.abs(press.y - last.y) > MULTI_CLICK_PX) return 1;
  return last.count + 1;
}

const BUTTONS = ["left", "middle", "right", "back", "forward"] as const;

export function mouseEvent(
  type: "mousePressed" | "mouseReleased" | "mouseMoved",
  point: { x: number; y: number },
  e: Modifiers & { button: number; buttons: number; detail?: number },
): PageInputEvent {
  const pressed = type !== "mouseMoved";
  const button = pressed ? (BUTTONS[e.button] ?? "left") : e.buttons & 1 ? "left" : e.buttons & 4 ? "middle" : e.buttons & 2 ? "right" : "none";
  return {
    method: "Input.dispatchMouseEvent",
    params: { type, x: point.x, y: point.y, button, buttons: e.buttons, clickCount: pressed ? Math.max(1, e.detail ?? 1) : 0, modifiers: modifiersOf(e) },
  };
}

export function wheelEvent(point: { x: number; y: number }, deltaX: number, deltaY: number, modifiers: number): PageInputEvent {
  return { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: point.x, y: point.y, deltaX, deltaY, modifiers } };
}

/** A wheel delta in pixels, whatever unit the device reported it in. */
export function wheelPixels(delta: number, mode: number, pageHeight: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * pageHeight;
  return delta;
}

type Key = Modifiers & { key: string; code: string; keyCode: number; location?: number; repeat?: boolean };

/**
 * The editing command a shortcut stands for. On a Mac the page does not
 * turn ⌘C or ⌘A into an action from key events alone; DevTools takes the
 * command with the key. ⌘V is left to the paste event, which carries the text.
 */
export function editingCommand(e: Key, mac: boolean): string | null {
  const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primary || e.altKey) return null;
  switch (e.key.toLowerCase()) {
    case "a":
      return e.shiftKey ? null : "selectAll";
    case "c":
      return e.shiftKey ? null : "copy";
    case "x":
      return e.shiftKey ? null : "cut";
    case "y":
      return !mac && !e.shiftKey ? "redo" : null;
    case "z":
      return e.shiftKey ? "redo" : "undo";
    default:
      return null;
  }
}

/** Escape chord that always releases keyboard focus from the embedded browser surface. */
export function isFocusEscapeKey(e: Pick<Key, "key" | "shiftKey" | "ctrlKey">): boolean {
  return e.key === "Escape" && (e.shiftKey || e.ctrlKey);
}

/** Whether a key press belongs to the page rather than to the app's own shortcuts. */
export function keyForPage(e: Key, mac: boolean, options?: { captureTab?: boolean }): boolean {
  if (isFocusEscapeKey(e)) return false;
  if (e.key === "Tab" && !options?.captureTab) return false;
  if (editingCommand(e, mac)) return true;
  // Other ⌘ / Ctrl chords are the app's (new tab, palette, close…), and ⌘V is the paste event's.
  return mac ? !e.metaKey : !e.ctrlKey;
}

/** The text a key types, if it types one. */
function typed(e: Key): string | undefined {
  if (e.key === "Enter") return "\r";
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) return e.key;
  return undefined;
}

export function keyEvents(type: "down" | "up", e: Key, mac: boolean): PageInputEvent {
  const text = type === "down" ? typed(e) : undefined;
  const command = type === "down" ? editingCommand(e, mac) : null;
  return {
    method: "Input.dispatchKeyEvent",
    params: {
      type: type === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      nativeVirtualKeyCode: e.keyCode,
      modifiers: modifiersOf(e),
      location: e.location ?? 0,
      autoRepeat: !!e.repeat,
      ...(text ? { text, unmodifiedText: text } : {}),
      ...(command ? { commands: [command] } : {}),
    },
  };
}

export function insertText(text: string): PageInputEvent {
  return { method: "Input.insertText", params: { text } };
}

/** Normalize CRLF/CR line endings to LF so multi-line paste works consistently across OSes. */
export function normalizeClipboardTextForPaste(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The largest frame side the stream sends; the view's scale keeps under it. */
export const MAX_FRAME_SIDE = 3840;

export interface ViewportMetrics {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  screenWidth: number;
  screenHeight: number;
}

export function computeViewportMetrics(
  width: number,
  height: number,
  pixelRatio: number,
  options?: { mobile?: boolean },
): ViewportMetrics {
  const w = Math.max(200, Math.floor(width));
  const h = Math.max(200, Math.floor(height));
  const dpr = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const scale = Math.max(1, Math.min(dpr, MAX_FRAME_SIDE / w, MAX_FRAME_SIDE / h));
  const deviceScaleFactor = Math.round(scale * 100) / 100;
  return {
    width: w,
    height: h,
    deviceScaleFactor,
    mobile: Boolean(options?.mobile),
    screenWidth: w,
    screenHeight: h,
  };
}

/**
 * Lay the page out at the view's size, at the screen's pixel ratio, so it
 * fills the view crisp the way a page in the app would. The ratio is lowered
 * when the view in device pixels would pass the largest frame.
 */
export function viewportEvent(
  width: number,
  height: number,
  pixelRatio: number,
  options?: { mobile?: boolean },
): PageInputEvent {
  const metrics = computeViewportMetrics(width, height, pixelRatio, options);
  return {
    method: "Emulation.setDeviceMetricsOverride",
    params: {
      width: metrics.width,
      height: metrics.height,
      deviceScaleFactor: metrics.deviceScaleFactor,
      mobile: metrics.mobile,
      screenWidth: metrics.screenWidth,
      screenHeight: metrics.screenHeight,
    },
  };
}

export function touchEmulationEvent(enabled: boolean): PageInputEvent {
  return { method: "Emulation.setTouchEmulationEnabled", params: { enabled } };
}

export function focusEmulationEvent(enabled: boolean): PageInputEvent {
  return { method: "Emulation.setFocusEmulationEnabled", params: { enabled } };
}

export function clearViewportOverrideEvent(): PageInputEvent {
  return { method: "Emulation.clearDeviceMetricsOverride", params: {} };
}

export type ColorSchemeEmulation = "auto" | "light" | "dark";
export type NetworkThrottlePreset = "online" | "fast3g" | "slow3g" | "offline";
export type CpuThrottleRate = 1 | 4 | 6;

/** Emulate CPU throttling via CDP `Emulation.setCPUThrottlingRate`. */
export function cpuThrottleEvent(rate: CpuThrottleRate): PageInputEvent {
  return {
    method: "Emulation.setCPUThrottlingRate",
    params: { rate },
  };
}

/** Emulate `prefers-color-scheme` (`""` resets to system/auto). */
export function colorSchemeEvent(scheme: ColorSchemeEmulation): PageInputEvent {
  return {
    method: "Emulation.setEmulatedMedia",
    params: {
      features: [
        {
          name: "prefers-color-scheme",
          value: scheme === "auto" ? "" : scheme,
        },
      ],
    },
  };
}

/** Emulate standard network conditions via CDP `Network.emulateNetworkConditions`. */
export function networkThrottleEvent(preset: NetworkThrottlePreset): PageInputEvent {
  switch (preset) {
    case "offline":
      return {
        method: "Network.emulateNetworkConditions",
        params: {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        },
      };
    case "slow3g":
      return {
        method: "Network.emulateNetworkConditions",
        params: {
          offline: false,
          latency: 400,
          downloadThroughput: Math.floor((500 * 1024) / 8),
          uploadThroughput: Math.floor((500 * 1024) / 8),
        },
      };
    case "fast3g":
      return {
        method: "Network.emulateNetworkConditions",
        params: {
          offline: false,
          latency: 150,
          downloadThroughput: Math.floor((1.6 * 1024 * 1024) / 8),
          uploadThroughput: Math.floor((750 * 1024) / 8),
        },
      };
    case "online":
    default:
      return {
        method: "Network.emulateNetworkConditions",
        params: {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        },
      };
  }
}

export interface ConsoleEntrySummary {
  id?: number;
  kind: "console" | "exception" | "network";
  level: "error" | "warning" | "info";
  text: string;
  url?: string | null;
  line?: number | null;
  status?: number | null;
  method?: string | null;
  durationMs?: number | null;
  resourceType?: string | null;
  errorText?: string | null;
  timestamp?: number;
}

/** Format a single console/exception/network entry for clipboard copy. */
export function formatConsoleEntryForCopy(entry: ConsoleEntrySummary): string {
  const levelTag = entry.level.toUpperCase();
  if (entry.kind === "network") {
    const method = entry.method ? `${entry.method.toUpperCase()} ` : "";
    const urlPart = entry.url?.trim() ?? "";
    const statusPart = entry.status != null ? ` (${entry.status})` : "";
    const durPart = entry.durationMs != null && Number.isFinite(entry.durationMs) ? ` [${Math.round(entry.durationMs)}ms]` : "";
    const detail = (entry.errorText?.trim() || entry.text.trim());
    const head = `${method}${urlPart}${statusPart}${durPart}`.trim();
    const body = head && detail ? `${head} — ${detail}` : head || detail || "Network error";
    return `[NETWORK ${levelTag}] ${body}`;
  }
  const kindTag = entry.kind === "exception" ? "EXCEPTION" : levelTag;
  const loc = entry.url?.trim()
    ? entry.line != null
      ? ` (${entry.url.trim()}:${entry.line})`
      : ` (${entry.url.trim()})`
    : "";
  const detail = entry.text.trim() || "(empty message)";
  return `[${kindTag}] ${detail}${loc}`;
}

/** Format captured console/exception/network entries into a concise markdown block for chat. */
export function formatConsoleEntriesForChat(
  entries: readonly ConsoleEntrySummary[],
  pageUrl: string,
): string {
  if (!entries.length) return "";
  const target = pageUrl.trim() || "current page";
  const lines: string[] = [`Browser console & network issues from ${target}:`, ""];
  for (const entry of entries) {
    lines.push(`- ${formatConsoleEntryForCopy(entry)}`);
  }
  return lines.join("\n");
}

/** Export captured console & network entries as a structured JSON debug bundle. */
export function buildConsoleJsonExport(
  entries: readonly ConsoleEntrySummary[],
  pageUrl: string,
): string {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      pageUrl: pageUrl.trim() || null,
      count: entries.length,
      entries: entries.map((e) => ({
        kind: e.kind,
        level: e.level,
        text: e.text,
        ...(e.url ? { url: e.url } : {}),
        ...(e.line != null ? { line: e.line } : {}),
        ...(e.method ? { method: e.method } : {}),
        ...(e.status != null ? { status: e.status } : {}),
        ...(e.durationMs != null ? { durationMs: e.durationMs } : {}),
        ...(e.resourceType ? { resourceType: e.resourceType } : {}),
        ...(e.errorText ? { errorText: e.errorText } : {}),
        ...(e.timestamp ? { timestamp: new Date(e.timestamp).toISOString() } : {}),
      })),
    },
    null,
    2,
  );
}

/** Export captured network entries as a HAR 1.2 JSON document. */
export function buildNetworkHarExport(
  entries: readonly ConsoleEntrySummary[],
  pageUrl: string,
): string {
  const networkEntries = entries.filter((e) => e.kind === "network");
  const startedDateTime = new Date(networkEntries[0]?.timestamp || Date.now()).toISOString();
  const har = {
    log: {
      version: "1.2",
      creator: { name: "TerminalX", version: "1.0" },
      pages: [
        {
          startedDateTime,
          id: "page_1",
          title: pageUrl.trim() || "about:blank",
          pageTimings: { onContentLoad: -1, onLoad: -1 },
        },
      ],
      entries: networkEntries.map((entry) => {
        const time = entry.durationMs != null && Number.isFinite(entry.durationMs) ? Math.max(0, entry.durationMs) : 0;
        const status = entry.status ?? 0;
        return {
          pageref: "page_1",
          startedDateTime: new Date(entry.timestamp || Date.now()).toISOString(),
          time,
          request: {
            method: (entry.method || "GET").toUpperCase(),
            url: entry.url || pageUrl || "about:blank",
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: [],
            queryString: [],
            headersSize: -1,
            bodySize: -1,
          },
          response: {
            status,
            statusText: entry.errorText || entry.text || "",
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: [],
            content: { size: 0, mimeType: "x-unknown" },
            redirectURL: "",
            headersSize: -1,
            bodySize: -1,
          },
          cache: {},
          timings: { send: 0, wait: time, receive: 0 },
          ...(entry.resourceType ? { _resourceType: entry.resourceType } : {}),
          ...(entry.errorText ? { _errorText: entry.errorText } : {}),
        };
      }),
    },
  };
  return JSON.stringify(har, null, 2);
}
