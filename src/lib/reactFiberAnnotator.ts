/**
 * Clean-room React-Fiber visual element annotator (PRO-615).
 *
 * Inspects DOM elements in a live preview or via Chrome DevTools Protocol
 * (`Runtime.evaluate`) by walking React's internal fiber nodes
 * (`__reactFiber$` / `__reactInternalInstance$`) to recover component display
 * names, `_debugSource` (`fileName`, `lineNumber`, `columnNumber`), owner
 * stacks, CSS selectors, ARIA roles/names, and viewport bounding rects.
 */

export interface FiberSourceLocation {
  fileName: string;
  lineNumber: number;
  columnNumber?: number | null;
}

export interface ElementBoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FiberOwnerFrame {
  name: string;
  source: FiberSourceLocation | null;
}

export interface ElementAnnotationTarget {
  componentName: string | null;
  source: FiberSourceLocation | null;
  ownerStack: FiberOwnerFrame[];
  selector: string;
  tagName: string;
  ariaRole: string | null;
  ariaName: string | null;
  textPreview: string | null;
  rect: ElementBoundingRect;
}

export interface VisualElementAnnotation {
  id: string;
  index: number;
  target: ElementAnnotationTarget;
  note: string;
  createdAt: number;
}

export interface ExtractFiberOptions {
  /** Maximum ancestor fiber hops when searching for a named component/source. */
  maxDepth?: number;
  /** Maximum owner stack frames to capture. */
  maxOwnerFrames?: number;
  /** Optional filesystem root prefix stripped from `_debugSource.fileName`. */
  stripPathPrefix?: string;
}

export interface CdpInspectorScriptOptions extends ExtractFiberOptions {
  /** Viewport X coordinate (CSS pixels) for `document.elementFromPoint(x, y)`. */
  x?: number;
  /** Viewport Y coordinate (CSS pixels) for `document.elementFromPoint(x, y)`. */
  y?: number;
  /** Optional CSS selector to inspect instead of viewport coordinates. */
  selector?: string;
}

export interface FormatPromptOptions {
  pageUrl?: string | null;
  includeOwnerStack?: boolean;
  includeAria?: boolean;
  includeRect?: boolean;
}

interface DebugSourceLike {
  fileName?: unknown;
  lineNumber?: unknown;
  columnNumber?: unknown;
}

interface DebugStackLike {
  stack?: unknown;
}

interface FiberNodeLike {
  type?: unknown;
  elementType?: unknown;
  name?: unknown;
  return?: FiberNodeLike | null;
  _debugOwner?: FiberNodeLike | null;
  owner?: FiberNodeLike | null;
  _debugSource?: DebugSourceLike | null;
  _debugStack?: DebugStackLike | string | null;
  debugStack?: DebugStackLike | string | null;
  debugLocation?: DebugStackLike | string | null;
}

const DEFAULT_MAX_DEPTH = 48;
const DEFAULT_MAX_OWNER_FRAMES = 8;
const MAX_TEXT_PREVIEW = 80;

const IMPLICIT_ROLES: Record<string, string> = {
  a: "link",
  area: "link",
  article: "article",
  aside: "complementary",
  button: "button",
  dialog: "dialog",
  footer: "contentinfo",
  form: "form",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  header: "banner",
  img: "img",
  li: "listitem",
  main: "main",
  nav: "navigation",
  ol: "list",
  option: "option",
  progress: "progressbar",
  section: "region",
  select: "combobox",
  summary: "button",
  table: "table",
  textarea: "textbox",
  ul: "list",
};

const INTERNAL_COMPONENT_NAMES = new Set([
  "Anonymous",
  "anonymous",
  "default",
  "_default",
  "Fragment",
  "Profiler",
  "StrictMode",
  "Suspense",
  "SuspenseList",
  "ContextProvider",
  "ContextConsumer",
  "Provider",
  "Consumer",
  "Offscreen",
  "Activity",
  "Lazy",
  "Portal",
  "ForwardRef",
  "Memo",
]);

function normalizeSourcePath(fileName: string, stripPathPrefix?: string): string {
  let normalized = fileName.replace(/\\/g, "/").trim();
  // Strip Vite/dev-server query strings or hashes when coming from stack URLs.
  normalized = normalized.replace(/[?#].*$/, "");
  // Unwrap Vite /@fs/ absolute paths, webpack-internal, file://, and dev-server origins.
  const viteFs = normalized.match(/^https?:\/\/[^/]+\/@fs(\/.*)$/i);
  if (viteFs) {
    normalized = viteFs[1];
  } else if (/^webpack-internal:\/\/\//i.test(normalized)) {
    normalized = normalized.replace(/^webpack-internal:\/\/\/(?:\.\/)?/i, "");
  } else if (/^webpack:\/\/[^/]*\//i.test(normalized)) {
    normalized = normalized.replace(/^webpack:\/\/[^/]*\/(?:\.\/)?/i, "");
  } else if (/^file:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^file:\/\/\/([A-Za-z]:\/)/i, "$1").replace(/^file:\/\//i, "");
  } else if (/^https?:\/\/[^/]+\//i.test(normalized)) {
    normalized = normalized.replace(/^https?:\/\/[^/]+\//i, "");
  }
  try {
    if (normalized.includes("%")) normalized = decodeURIComponent(normalized);
  } catch {
    // Keep raw path if URI decoding fails
  }
  if (!stripPathPrefix) return normalized;
  const cleanPrefix = stripPathPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
  if (cleanPrefix && normalized.startsWith(`${cleanPrefix}/`)) {
    return normalized.slice(cleanPrefix.length + 1);
  }
  return normalized;
}

function isInternalStackFrame(line: string, rawFile: string): boolean {
  const lowerLine = line.toLowerCase();
  const lowerFile = rawFile.toLowerCase();
  return (
    !rawFile ||
    rawFile.startsWith("<") ||
    lowerFile === "native" ||
    lowerFile.startsWith("chrome-extension://") ||
    lowerFile.startsWith("devtools://") ||
    lowerFile.includes("/node_modules/") ||
    lowerFile.includes("\\node_modules\\") ||
    lowerFile.includes("react-jsx-dev-runtime") ||
    lowerFile.includes("react_jsx-dev-runtime") ||
    lowerFile.includes("react-jsx-runtime") ||
    lowerFile.includes("react_jsx-runtime") ||
    lowerFile.includes("react-dom") ||
    lowerLine.includes("react-stack-top-frame") ||
    /\bjsxdev(?:impl)?\b/.test(lowerLine) ||
    /\bjsxwithvalidation\b/.test(lowerLine)
  );
}

function safeGet(obj: unknown, key: string): unknown {
  if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readStringProp(obj: unknown, key: string): string | null {
  const value = safeGet(obj, key);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseDebugStack(
  stackInput: unknown,
  stripPathPrefix?: string,
): FiberSourceLocation | null {
  const rawStack = typeof stackInput === "string" ? stackInput : safeGet(stackInput, "stack");
  const stackText = typeof rawStack === "string" ? rawStack : null;
  if (!stackText) return null;

  const lines = stackText.split(/\r?\n/);
  for (let i = 0; i < lines.length && i < 24; i += 1) {
    const line = lines[i]?.trim();
    if (!line || /^error(?::|$)/i.test(line)) continue;

    // Chrome/V8: "at Component (url:line:col)" or "at url:line:col"
    // Firefox/Safari: "Component@url:line:col"
    const match =
      line.match(/^at\s+(?:.+?\s+\()?(.+?):(\d+)(?::(\d+))?\)?$/) ??
      line.match(/^(?:[^@\s]*@)?(.+?):(\d+)(?::(\d+))?$/);
    if (!match) continue;

    const rawFile = match[1]?.trim() ?? "";
    const lineNumber = Number(match[2]);
    const colRaw = match[3] != null ? Number(match[3]) : null;
    if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;
    if (isInternalStackFrame(line, rawFile)) continue;

    const fileName = normalizeSourcePath(rawFile, stripPathPrefix);
    if (!fileName) continue;

    const columnNumber =
      colRaw != null && Number.isFinite(colRaw) && colRaw >= 0 ? Math.trunc(colRaw) : null;
    return {
      fileName,
      lineNumber: Math.trunc(lineNumber),
      ...(columnNumber != null ? { columnNumber } : {}),
    };
  }
  return null;
}

function readDebugSource(
  fiber: FiberNodeLike | null | undefined,
  stripPathPrefix?: string,
): FiberSourceLocation | null {
  if (!fiber || typeof fiber !== "object") return null;
  const raw = safeGet(fiber, "_debugSource");
  if (raw && typeof raw === "object") {
    const rawFile = safeGet(raw, "fileName");
    const rawLine = safeGet(raw, "lineNumber");
    if (
      typeof rawFile === "string" &&
      rawFile.trim() &&
      typeof rawLine === "number" &&
      Number.isFinite(rawLine) &&
      rawLine >= 1
    ) {
      const rawCol = safeGet(raw, "columnNumber");
      const col =
        typeof rawCol === "number" && Number.isFinite(rawCol) && rawCol >= 0
          ? Math.trunc(rawCol)
          : null;
      return {
        fileName: normalizeSourcePath(rawFile, stripPathPrefix),
        lineNumber: Math.trunc(rawLine),
        ...(col != null ? { columnNumber: col } : {}),
      };
    }
  }

  // React 19 dev builds removed `_debugSource` in favor of `_debugStack` / `debugStack` / `debugLocation`.
  return (
    parseDebugStack(safeGet(fiber, "_debugStack"), stripPathPrefix) ??
    parseDebugStack(safeGet(fiber, "debugStack"), stripPathPrefix) ??
    parseDebugStack(safeGet(fiber, "debugLocation"), stripPathPrefix)
  );
}

function readComponentName(typeValue: unknown): string | null {
  if (!typeValue || typeof typeValue === "string") return null;
  if (typeof typeValue === "function" || typeof typeValue === "object") {
    const render = safeGet(typeValue, "render");
    const innerType = safeGet(typeValue, "type");
    const innerRender = safeGet(innerType, "render");
    const direct =
      readStringProp(typeValue, "displayName") ||
      readStringProp(typeValue, "name") ||
      readStringProp(render, "displayName") ||
      readStringProp(render, "name") ||
      readStringProp(innerType, "displayName") ||
      readStringProp(innerType, "name") ||
      readStringProp(innerRender, "displayName") ||
      readStringProp(innerRender, "name") ||
      null;
    if (!direct || INTERNAL_COMPONENT_NAMES.has(direct)) return null;
    return direct;
  }
  return null;
}

function readFiberComponentName(fiber: FiberNodeLike | null | undefined): string | null {
  if (!fiber || typeof fiber !== "object") return null;
  const fiberType = safeGet(fiber, "type");
  const fromType = readComponentName(fiberType) ?? readComponentName(safeGet(fiber, "elementType"));
  if (fromType) return fromType;
  // React 19 ComponentInfo (e.g. RSC `_debugOwner`) exposes `name` directly without `type`.
  if (fiberType == null) {
    const trimmed = readStringProp(fiber, "name");
    if (trimmed && !INTERNAL_COMPONENT_NAMES.has(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function findFiberOnElement(element: Element): FiberNodeLike | null {
  try {
    const record = element as unknown as Record<string, unknown>;
    const keys = Object.keys(record);
    for (const key of keys) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
        const value = safeGet(record, key);
        if (value && typeof value === "object") {
          return value as FiberNodeLike;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function escapeCssIdent(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/([^\w-])/g, "\\$1");
}

/** Build a deterministic, concise CSS selector for an element. */
export function buildElementSelector(element: Element): string {
  const id = element.getAttribute("id")?.trim();
  if (id) {
    return `#${escapeCssIdent(id)}`;
  }

  const testId = element.getAttribute("data-testid")?.trim();
  if (testId) {
    return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
  }

  const segments: string[] = [];
  let current: Element | null = element;
  let depth = 0;

  while (current && depth < 5) {
    const tag = current.tagName.toLowerCase();
    if (tag === "html" || tag === "body") break;

    const currentId = current.getAttribute("id")?.trim();
    if (currentId) {
      segments.unshift(`#${escapeCssIdent(currentId)}`);
      break;
    }

    const currentTestId = current.getAttribute("data-testid")?.trim();
    if (currentTestId && depth > 0) {
      segments.unshift(`[data-testid="${currentTestId.replace(/"/g, '\\"')}"]`);
      break;
    }

    let part = tag;
    const classes = Array.from(current.classList ?? [])
      .filter((cls) => cls && !cls.startsWith("tx-") && !cls.includes(":") && cls.length <= 32)
      .slice(0, 2);
    if (classes.length > 0) {
      part += classes.map((cls) => `.${escapeCssIdent(cls)}`).join("");
    }

    const parent: Element | null = current.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter(
        (child) => child.tagName === current!.tagName,
      );
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(current) + 1;
        part += `:nth-of-type(${idx})`;
      }
    }

    segments.unshift(part);
    current = parent;
    depth += 1;
  }

  return segments.join(" > ") || element.tagName.toLowerCase();
}

function resolveAriaRole(element: Element): string | null {
  const explicit = element.getAttribute("role")?.trim();
  if (explicit) {
    const first = explicit.split(/\s+/)[0];
    if (first) return first;
  }

  const tag = element.tagName.toLowerCase();
  if ((tag === "a" || tag === "area") && !element.hasAttribute("href")) return null;
  if (tag === "input") {
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    if (inputType === "checkbox") return "checkbox";
    if (inputType === "radio") return "radio";
    if (inputType === "button" || inputType === "submit" || inputType === "reset") return "button";
    if (inputType === "search") return "searchbox";
    if (inputType === "number") return "spinbutton";
    if (inputType === "range") return "slider";
    return "textbox";
  }
  if (tag === "select") {
    const size = Number(element.getAttribute("size") ?? "0");
    return element.hasAttribute("multiple") || (Number.isFinite(size) && size > 1)
      ? "listbox"
      : "combobox";
  }
  return IMPLICIT_ROLES[tag] ?? null;
}

function collapseWhitespace(text: string | null | undefined, maxLen = MAX_TEXT_PREVIEW): string | null {
  if (!text) return null;
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function resolveAriaName(element: Element): string | null {
  const directLabel = collapseWhitespace(element.getAttribute("aria-label"));
  if (directLabel) return directLabel;

  const labelledBy = element.getAttribute("aria-labelledby")?.trim();
  if (labelledBy) {
    const root = typeof element.getRootNode === "function" ? element.getRootNode() : null;
    const lookupRoot =
      root && typeof (root as Document | ShadowRoot).getElementById === "function"
        ? (root as Document | ShadowRoot)
        : element.ownerDocument;
    if (lookupRoot) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => lookupRoot.getElementById(id)?.textContent ?? "")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        return collapseWhitespace(parts.join(" "));
      }
    }
  }

  const tag = element.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    const labels = (element as HTMLInputElement).labels;
    if (labels && labels.length > 0) {
      const joined = Array.from(labels)
        .map((label) => label.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ");
      const collapsed = collapseWhitespace(joined);
      if (collapsed) return collapsed;
    }
    const wrappingLabel = typeof element.closest === "function" ? element.closest("label") : null;
    if (wrappingLabel) {
      const collapsed = collapseWhitespace(wrappingLabel.textContent);
      if (collapsed) return collapsed;
    }
  }

  const alt = collapseWhitespace(element.getAttribute("alt"));
  if (alt) return alt;

  const title = collapseWhitespace(element.getAttribute("title"));
  if (title) return title;

  const placeholder = collapseWhitespace(element.getAttribute("placeholder"));
  if (placeholder) return placeholder;

  if (tag === "input") {
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    if (inputType === "button" || inputType === "submit" || inputType === "reset") {
      const value = collapseWhitespace(element.getAttribute("value"));
      if (value) return value;
    }
  }

  return collapseWhitespace(element.textContent);
}

function readBoundingRect(element: Element): ElementBoundingRect {
  if (typeof element.getBoundingClientRect !== "function") {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const rect = element.getBoundingClientRect();
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * Walk React Fiber metadata attached to `element` and return component name,
 * `_debugSource` / `_debugStack`, owner stack, CSS selector, ARIA role/name,
 * and bounding rect.
 */
export function extractFiberSourceFromElement(
  element: Element | null | undefined,
  options: ExtractFiberOptions = {},
): ElementAnnotationTarget | null {
  if (!element) return null;

  const maxDepth = Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxOwnerFrames = Math.max(1, options.maxOwnerFrames ?? DEFAULT_MAX_OWNER_FRAMES);
  const stripPathPrefix = options.stripPathPrefix;

  const startingFiber = findFiberOnElement(element);
  let componentName: string | null = null;
  let source: FiberSourceLocation | null = null;
  const ownerStack: FiberOwnerFrame[] = [];

  if (startingFiber) {
    try {
      // 1. Immediate host element source (often points to the JSX call site inside the owner component).
      source = readDebugSource(startingFiber, stripPathPrefix);

      // 2. Walk `_debugOwner` / React 19 `owner` first for accurate logical React component ownership.
      const seenOwners = new WeakSet<object>();
      let ownerCursor = (safeGet(startingFiber, "_debugOwner") ??
        safeGet(startingFiber, "owner")) as FiberNodeLike | null | undefined;
      let ownerSteps = 0;

      while (ownerCursor && typeof ownerCursor === "object" && ownerSteps < maxDepth) {
        if (seenOwners.has(ownerCursor)) break;
        seenOwners.add(ownerCursor);
        ownerSteps += 1;

        const name = readFiberComponentName(ownerCursor);
        const frameSource = readDebugSource(ownerCursor, stripPathPrefix);

        if (name) {
          if (!componentName) componentName = name;
          if (ownerStack.length < maxOwnerFrames) {
            ownerStack.push({ name, source: frameSource });
          }
        }
        if (!source && frameSource) {
          source = frameSource;
        }

        ownerCursor = (safeGet(ownerCursor, "_debugOwner") ??
          safeGet(ownerCursor, "owner")) as FiberNodeLike | null | undefined;
      }

      // 3. Walk `.return` tree to fill missing component name / source / ancestor stack.
      const seenReturn = new WeakSet<object>();
      let cursor: FiberNodeLike | null | undefined = startingFiber;
      let steps = 0;

      while (cursor && typeof cursor === "object" && steps < maxDepth) {
        if (seenReturn.has(cursor)) break;
        seenReturn.add(cursor);
        steps += 1;

        const name = readFiberComponentName(cursor);
        const nodeSource = readDebugSource(cursor, stripPathPrefix);

        if (!source && nodeSource) {
          source = nodeSource;
        }
        if (name) {
          if (!componentName) componentName = name;
          if (
            ownerStack.length < maxOwnerFrames &&
            !ownerStack.some((frame) => frame.name === name && frame.source?.lineNumber === nodeSource?.lineNumber)
          ) {
            ownerStack.push({ name, source: nodeSource });
          }
        }

        cursor = safeGet(cursor, "return") as FiberNodeLike | null | undefined;
      }
    } catch {
      // Degrade cleanly to DOM metadata if a fiber Proxy throws during traversal.
    }
  }

  return {
    componentName,
    source,
    ownerStack,
    selector: buildElementSelector(element),
    tagName: element.tagName.toLowerCase(),
    ariaRole: resolveAriaRole(element),
    ariaName: resolveAriaName(element),
    textPreview: collapseWhitespace(element.textContent),
    rect: readBoundingRect(element),
  };
}

/**
 * Validate and normalize an untrusted element-inspection payload (e.g. from CDP
 * or Tauri IPC) into a well-typed `ElementAnnotationTarget`. Never throws.
 */
export function normalizeElementAnnotationTarget(raw: unknown): ElementAnnotationTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawRect = obj.rect;
  if (!rawRect || typeof rawRect !== "object") return null;
  const r = rawRect as Record<string, unknown>;
  const x = typeof r.x === "number" && Number.isFinite(r.x) ? r.x : null;
  const y = typeof r.y === "number" && Number.isFinite(r.y) ? r.y : null;
  const width = typeof r.width === "number" && Number.isFinite(r.width) ? Math.max(0, r.width) : null;
  const height = typeof r.height === "number" && Number.isFinite(r.height) ? Math.max(0, r.height) : null;
  if (x === null || y === null || width === null || height === null) return null;

  const tagName =
    typeof obj.tagName === "string" && obj.tagName.trim()
      ? obj.tagName.trim().toLowerCase()
      : "element";
  const selector =
    typeof obj.selector === "string" && obj.selector.trim() ? obj.selector.trim() : tagName;

  const parseSource = (value: unknown): FiberSourceLocation | null => {
    if (!value || typeof value !== "object") return null;
    const s = value as Record<string, unknown>;
    if (typeof s.fileName !== "string" || !s.fileName.trim()) return null;
    if (typeof s.lineNumber !== "number" || !Number.isFinite(s.lineNumber) || s.lineNumber < 1) {
      return null;
    }
    const col =
      typeof s.columnNumber === "number" && Number.isFinite(s.columnNumber) && s.columnNumber >= 0
        ? Math.trunc(s.columnNumber)
        : null;
    return {
      fileName: s.fileName.trim(),
      lineNumber: Math.trunc(s.lineNumber),
      ...(col != null ? { columnNumber: col } : {}),
    };
  };

  const componentName =
    typeof obj.componentName === "string" && obj.componentName.trim()
      ? obj.componentName.trim()
      : null;
  const source = parseSource(obj.source);

  const ownerStack: FiberOwnerFrame[] = [];
  if (Array.isArray(obj.ownerStack)) {
    for (const item of obj.ownerStack) {
      if (ownerStack.length >= DEFAULT_MAX_OWNER_FRAMES) break;
      if (!item || typeof item !== "object") continue;
      const frame = item as Record<string, unknown>;
      if (typeof frame.name !== "string" || !frame.name.trim()) continue;
      ownerStack.push({
        name: frame.name.trim(),
        source: parseSource(frame.source),
      });
    }
  }

  return {
    componentName,
    source,
    ownerStack,
    selector,
    tagName,
    ariaRole: typeof obj.ariaRole === "string" && obj.ariaRole.trim() ? obj.ariaRole.trim() : null,
    ariaName: typeof obj.ariaName === "string" && obj.ariaName.trim() ? obj.ariaName.trim() : null,
    textPreview:
      typeof obj.textPreview === "string" && obj.textPreview.trim() ? obj.textPreview.trim() : null,
    rect: { x, y, width, height },
  };
}

/**
 * Build a self-contained, CSP/error-resilient JavaScript IIFE suitable for
 * Chrome DevTools Protocol `Runtime.evaluate({ expression, returnByValue: true })`.
 *
 * When `x` and `y` are given, inspects `document.elementFromPoint(x, y)` (descending
 * into open shadow roots and same-origin iframes, with zero-throw fallback on
 * cross-origin iframes).
 * When `selector` is given, inspects `document.querySelector(selector)`.
 * Otherwise inspects `document.activeElement`.
 */
export function buildCdpInspectorScript(options: CdpInspectorScriptOptions = {}): string {
  const config = {
    x: typeof options.x === "number" && Number.isFinite(options.x) ? options.x : null,
    y: typeof options.y === "number" && Number.isFinite(options.y) ? options.y : null,
    selector: typeof options.selector === "string" && options.selector.trim() ? options.selector.trim() : null,
    maxDepth: Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH),
    maxOwnerFrames: Math.max(1, options.maxOwnerFrames ?? DEFAULT_MAX_OWNER_FRAMES),
    stripPathPrefix: options.stripPathPrefix ?? null,
  };

  return `(() => {
  try {
    const cfg = ${JSON.stringify(config)};
    const INTERNAL = new Set(${JSON.stringify(Array.from(INTERNAL_COMPONENT_NAMES))});
    const IMPLICIT_ROLES = ${JSON.stringify(IMPLICIT_ROLES)};

    const collapse = (text, maxLen = ${MAX_TEXT_PREVIEW}) => {
      if (!text) return null;
      const compact = String(text).replace(/\\s+/g, " ").trim();
      if (!compact) return null;
      return compact.length > maxLen ? compact.slice(0, maxLen - 1) + "…" : compact;
    };

    const normalizePath = (fileName) => {
      let norm = String(fileName).replace(/\\\\/g, "/").trim();
      norm = norm.replace(/[?#].*$/, "");
      const viteFs = norm.match(/^https?:\\/\\/[^/]+\\/@fs(\\/.*)$/i);
      if (viteFs) {
        norm = viteFs[1];
      } else if (/^webpack-internal:\\/\\/\\//i.test(norm)) {
        norm = norm.replace(/^webpack-internal:\\/\\/\\/(?:\\.\\/)?/i, "");
      } else if (/^webpack:\\/\\/[^/]*\\//i.test(norm)) {
        norm = norm.replace(/^webpack:\\/\\/[^/]*\\/(?:\\.\\/)?/i, "");
      } else if (/^file:\\/\\//i.test(norm)) {
        norm = norm.replace(/^file:\\/\\/\\/([A-Za-z]:\\/)/i, "$1").replace(/^file:\\/\\//i, "");
      } else if (/^https?:\\/\\/[^/]+\\//i.test(norm)) {
        norm = norm.replace(/^https?:\\/\\/[^/]+\\//i, "");
      }
      try { if (norm.includes("%")) norm = decodeURIComponent(norm); } catch {}
      if (!cfg.stripPathPrefix) return norm;
      const prefix = String(cfg.stripPathPrefix).replace(/\\\\/g, "/").replace(/\\/+$/, "");
      return prefix && norm.startsWith(prefix + "/") ? norm.slice(prefix.length + 1) : norm;
    };

    const isInternalFrame = (line, rawFile) => {
      const ll = line.toLowerCase();
      const lf = rawFile.toLowerCase();
      return (
        !rawFile ||
        rawFile.startsWith("<") ||
        lf === "native" ||
        lf.startsWith("chrome-extension://") ||
        lf.startsWith("devtools://") ||
        lf.includes("/node_modules/") ||
        lf.includes("\\\\node_modules\\\\") ||
        lf.includes("react-jsx-dev-runtime") ||
        lf.includes("react_jsx-dev-runtime") ||
        lf.includes("react-jsx-runtime") ||
        lf.includes("react_jsx-runtime") ||
        lf.includes("react-dom") ||
        ll.includes("react-stack-top-frame") ||
        /\\bjsxdev(?:impl)?\\b/.test(ll) ||
        /\\bjsxwithvalidation\\b/.test(ll)
      );
    };

    const safeGet = (obj, key) => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
      try { return obj[key]; } catch { return undefined; }
    };

    const readStringProp = (obj, key) => {
      const v = safeGet(obj, key);
      return typeof v === "string" && v.trim() ? v.trim() : null;
    };

    const parseStack = (stackInput) => {
      const rawStack = typeof stackInput === "string" ? stackInput : safeGet(stackInput, "stack");
      const text = typeof rawStack === "string" ? rawStack : null;
      if (!text) return null;
      const lines = text.split(/\\r?\\n/);
      for (let i = 0; i < lines.length && i < 24; i += 1) {
        const line = lines[i] ? lines[i].trim() : "";
        if (!line || /^error(?::|$)/i.test(line)) continue;
        const m =
          line.match(/^at\\s+(?:.+?\\s+\\()?(.+?):(\\d+)(?::(\\d+))?\\)?$/) ||
          line.match(/^(?:[^@\\s]*@)?(.+?):(\\d+)(?::(\\d+))?$/);
        if (!m) continue;
        const rawFile = m[1] ? m[1].trim() : "";
        const lineNumber = Number(m[2]);
        const colRaw = m[3] != null ? Number(m[3]) : null;
        if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;
        if (isInternalFrame(line, rawFile)) continue;
        const fileName = normalizePath(rawFile);
        if (!fileName) continue;
        const out = { fileName, lineNumber: Math.trunc(lineNumber) };
        if (colRaw != null && Number.isFinite(colRaw) && colRaw >= 0) {
          out.columnNumber = Math.trunc(colRaw);
        }
        return out;
      }
      return null;
    };

    const readSource = (fiber) => {
      if (!fiber || typeof fiber !== "object") return null;
      const raw = safeGet(fiber, "_debugSource");
      if (raw && typeof raw === "object") {
        const rawFile = safeGet(raw, "fileName");
        const rawLine = safeGet(raw, "lineNumber");
        if (
          typeof rawFile === "string" &&
          rawFile.trim() &&
          typeof rawLine === "number" &&
          Number.isFinite(rawLine) &&
          rawLine >= 1
        ) {
          const out = { fileName: normalizePath(rawFile), lineNumber: Math.trunc(rawLine) };
          const rawCol = safeGet(raw, "columnNumber");
          if (typeof rawCol === "number" && Number.isFinite(rawCol) && rawCol >= 0) {
            out.columnNumber = Math.trunc(rawCol);
          }
          return out;
        }
      }
      return (
        parseStack(safeGet(fiber, "_debugStack")) ||
        parseStack(safeGet(fiber, "debugStack")) ||
        parseStack(safeGet(fiber, "debugLocation"))
      );
    };

    const readName = (t) => {
      if (!t || typeof t === "string") return null;
      if (typeof t === "function" || typeof t === "object") {
        const render = safeGet(t, "render");
        const innerType = safeGet(t, "type");
        const innerRender = safeGet(innerType, "render");
        const direct =
          readStringProp(t, "displayName") ||
          readStringProp(t, "name") ||
          readStringProp(render, "displayName") ||
          readStringProp(render, "name") ||
          readStringProp(innerType, "displayName") ||
          readStringProp(innerType, "name") ||
          readStringProp(innerRender, "displayName") ||
          readStringProp(innerRender, "name") ||
          null;
        return direct && !INTERNAL.has(direct) ? direct : null;
      }
      return null;
    };

    const readFiberName = (fiber) => {
      if (!fiber || typeof fiber !== "object") return null;
      const fiberType = safeGet(fiber, "type");
      const fromType = readName(fiberType) || readName(safeGet(fiber, "elementType"));
      if (fromType) return fromType;
      if (fiberType == null) {
        const trimmed = readStringProp(fiber, "name");
        if (trimmed && !INTERNAL.has(trimmed)) return trimmed;
      }
      return null;
    };

    const escapeIdent = (v) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(v)
        : String(v).replace(/([^\\w-])/g, "\\\\$1");

    const buildSelector = (el) => {
      const id = el.getAttribute("id") && el.getAttribute("id").trim();
      if (id) return "#" + escapeIdent(id);
      const tid = el.getAttribute("data-testid") && el.getAttribute("data-testid").trim();
      if (tid) return '[data-testid="' + tid.replace(/"/g, '\\\\"') + '"]';
      const segs = [];
      let cur = el;
      let d = 0;
      while (cur && d < 5) {
        const tag = cur.tagName.toLowerCase();
        if (tag === "html" || tag === "body") break;
        const cid = cur.getAttribute("id") && cur.getAttribute("id").trim();
        if (cid) { segs.unshift("#" + escapeIdent(cid)); break; }
        let part = tag;
        const cls = Array.from(cur.classList || []).filter((c) => c && !c.startsWith("tx-") && !c.includes(":") && c.length <= 32).slice(0, 2);
        if (cls.length) part += cls.map((c) => "." + escapeIdent(c)).join("");
        const parent = cur.parentElement;
        if (parent) {
          const sibs = Array.from(parent.children).filter((ch) => ch.tagName === cur.tagName);
          if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
        }
        segs.unshift(part);
        cur = parent;
        d += 1;
      }
      return segs.join(" > ") || el.tagName.toLowerCase();
    };

    const resolveRole = (el) => {
      const explicit = el.getAttribute("role") && el.getAttribute("role").trim();
      if (explicit) {
        const first = explicit.split(/\\s+/)[0];
        if (first) return first;
      }
      const tag = el.tagName.toLowerCase();
      if ((tag === "a" || tag === "area") && !el.hasAttribute("href")) return null;
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "button" || t === "submit" || t === "reset") return "button";
        if (t === "search") return "searchbox";
        if (t === "number") return "spinbutton";
        if (t === "range") return "slider";
        return "textbox";
      }
      if (tag === "select") {
        const size = Number(el.getAttribute("size") || "0");
        return el.hasAttribute("multiple") || (Number.isFinite(size) && size > 1) ? "listbox" : "combobox";
      }
      return IMPLICIT_ROLES[tag] || null;
    };

    const resolveAriaName = (el) => {
      const direct = collapse(el.getAttribute("aria-label"));
      if (direct) return direct;
      const labelledBy = el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim();
      if (labelledBy) {
        const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
        const lookupRoot = root && typeof root.getElementById === "function" ? root : el.ownerDocument;
        if (lookupRoot) {
          const parts = labelledBy.split(/\\s+/).map((id) => {
            const node = lookupRoot.getElementById(id);
            return node && node.textContent ? node.textContent.trim() : "";
          }).filter(Boolean);
          if (parts.length) return collapse(parts.join(" "));
        }
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (el.labels && el.labels.length) {
          const joined = Array.from(el.labels).map((l) => (l && l.textContent ? l.textContent.trim() : "")).filter(Boolean).join(" ");
          const c = collapse(joined);
          if (c) return c;
        }
        const wrap = typeof el.closest === "function" ? el.closest("label") : null;
        if (wrap) {
          const c = collapse(wrap.textContent);
          if (c) return c;
        }
      }
      const alt = collapse(el.getAttribute("alt"));
      if (alt) return alt;
      const title = collapse(el.getAttribute("title"));
      if (title) return title;
      const placeholder = collapse(el.getAttribute("placeholder"));
      if (placeholder) return placeholder;
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "button" || t === "submit" || t === "reset") {
          const val = collapse(el.getAttribute("value"));
          if (val) return val;
        }
      }
      return collapse(el.textContent);
    };

    let el = null;
    let offsetX = 0;
    let offsetY = 0;
    let totalScaleX = 1;
    let totalScaleY = 1;
    if (cfg.x !== null && cfg.y !== null && typeof document.elementFromPoint === "function") {
      let doc = document;
      let curX = cfg.x;
      let curY = cfg.y;
      for (let depth = 0; depth < 6; depth += 1) {
        const hit = typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(curX, curY) : null;
        if (!hit || hit.nodeType !== 1) break;
        el = hit;
        let shadow = el.shadowRoot;
        let sDepth = 0;
        while (shadow && typeof shadow.elementFromPoint === "function" && sDepth < 6) {
          const inner = shadow.elementFromPoint(curX, curY);
          if (!inner || inner === el || inner.nodeType !== 1) break;
          el = inner;
          shadow = el.shadowRoot;
          sDepth += 1;
        }
        if (el.tagName && el.tagName.toLowerCase() === "iframe") {
          try {
            const childDoc = el.contentDocument;
            if (!childDoc || typeof childDoc.elementFromPoint !== "function") break;
            const fRect = el.getBoundingClientRect();
            const view = doc.defaultView || (typeof window !== "undefined" ? window : null);
            const cs = view && typeof view.getComputedStyle === "function" ? view.getComputedStyle(el) : null;
            const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : 0; };
            const bl = cs ? px(cs.borderLeftWidth) : 0;
            const br = cs ? px(cs.borderRightWidth) : 0;
            const bt = cs ? px(cs.borderTopWidth) : 0;
            const bb = cs ? px(cs.borderBottomWidth) : 0;
            const pl = cs ? px(cs.paddingLeft) : 0;
            const pr = cs ? px(cs.paddingRight) : 0;
            const pt = cs ? px(cs.paddingTop) : 0;
            const pb = cs ? px(cs.paddingBottom) : 0;
            const ow = Number(el.offsetWidth) || 0;
            const oh = Number(el.offsetHeight) || 0;
            const scaleX = ow > 0 && fRect.width > 0 ? fRect.width / ow : 1;
            const scaleY = oh > 0 && fRect.height > 0 ? fRect.height / oh : 1;
            const contentLeft = fRect.left + (bl + pl) * scaleX;
            const contentTop = fRect.top + (bt + pt) * scaleY;
            const layoutW = ow > 0 ? ow : fRect.width;
            const layoutH = oh > 0 ? oh : fRect.height;
            const contentW = Math.max(0, layoutW - bl - br - pl - pr);
            const contentH = Math.max(0, layoutH - bt - bb - pt - pb);
            const nextX = (curX - contentLeft) / scaleX;
            const nextY = (curY - contentTop) / scaleY;
            if (
              !Number.isFinite(nextX) ||
              !Number.isFinite(nextY) ||
              nextX < 0 ||
              nextY < 0 ||
              (contentW > 0 && nextX > contentW) ||
              (contentH > 0 && nextY > contentH)
            ) {
              break;
            }
            const inside = childDoc.elementFromPoint(nextX, nextY);
            if (!inside || inside.nodeType !== 1) break;
            offsetX += contentLeft * totalScaleX;
            offsetY += contentTop * totalScaleY;
            totalScaleX *= scaleX;
            totalScaleY *= scaleY;
            curX = nextX;
            curY = nextY;
            doc = childDoc;
            continue;
          } catch {
            break;
          }
        }
        break;
      }
    } else if (cfg.selector) {
      el = document.querySelector(cfg.selector);
    } else {
      el = document.activeElement;
    }
    if (!el || el.nodeType !== 1) return null;

    let startFiber = null;
    try {
      for (const key of Object.keys(el)) {
        if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
          const val = safeGet(el, key);
          if (val && typeof val === "object") { startFiber = val; break; }
        }
      }
    } catch {
      startFiber = null;
    }

    let componentName = null;
    let source = null;
    const ownerStack = [];

    if (startFiber) {
      try {
        source = readSource(startFiber);

        const seenOwners = new WeakSet();
        let owner = safeGet(startFiber, "_debugOwner") || safeGet(startFiber, "owner");
        let oSteps = 0;
        while (owner && typeof owner === "object" && oSteps < cfg.maxDepth) {
          if (seenOwners.has(owner)) break;
          seenOwners.add(owner);
          oSteps += 1;
          const name = readFiberName(owner);
          const src = readSource(owner);
          if (name) {
            if (!componentName) componentName = name;
            if (ownerStack.length < cfg.maxOwnerFrames) ownerStack.push({ name, source: src });
          }
          if (!source && src) source = src;
          owner = safeGet(owner, "_debugOwner") || safeGet(owner, "owner");
        }

        const seenReturn = new WeakSet();
        let cur = startFiber;
        let steps = 0;
        while (cur && typeof cur === "object" && steps < cfg.maxDepth) {
          if (seenReturn.has(cur)) break;
          seenReturn.add(cur);
          steps += 1;
          const name = readFiberName(cur);
          const src = readSource(cur);
          if (!source && src) source = src;
          if (name) {
            if (!componentName) componentName = name;
            if (
              ownerStack.length < cfg.maxOwnerFrames &&
              !ownerStack.some((f) => f.name === name && (f.source ? f.source.lineNumber : null) === (src ? src.lineNumber : null))
            ) {
              ownerStack.push({ name, source: src });
            }
          }
          cur = safeGet(cur, "return");
        }
      } catch {
        // Degrade cleanly to DOM metadata if a fiber Proxy throws during traversal.
      }
    }

    const rawRect = typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };

    return {
      componentName,
      source,
      ownerStack,
      selector: buildSelector(el),
      tagName: el.tagName.toLowerCase(),
      ariaRole: resolveRole(el),
      ariaName: resolveAriaName(el),
      textPreview: collapse(el.textContent),
      rect: {
        x: Math.round(offsetX + rawRect.left * totalScaleX),
        y: Math.round(offsetY + rawRect.top * totalScaleY),
        width: Math.round(rawRect.width * totalScaleX),
        height: Math.round(rawRect.height * totalScaleY),
      },
    };
  } catch {
    return null;
  }
})()`;
}

/**
 * Format a target's component + source location label, e.g.
 * `SubmitButton (src/components/Form.tsx:42)`.
 */
export function formatTargetHeading(target: ElementAnnotationTarget): string {
  const sourceLabel = target.source
    ? `${target.source.fileName}:${target.source.lineNumber}`
    : null;

  if (target.componentName && sourceLabel) {
    return `${target.componentName} (${sourceLabel})`;
  }
  if (target.componentName) {
    return `${target.componentName} (${target.selector})`;
  }
  if (sourceLabel) {
    return `${target.selector} (${sourceLabel})`;
  }
  return target.selector;
}

/**
 * Format one or more visual element annotations into structured prompt blocks
 * ready to insert into the active chat composer.
 */
export function formatElementAnnotationForPrompt(
  input: VisualElementAnnotation | readonly VisualElementAnnotation[],
  options: FormatPromptOptions = {},
): string {
  const list: readonly VisualElementAnnotation[] = Array.isArray(input) ? input : [input];
  if (list.length === 0) return "";

  const includeOwnerStack = options.includeOwnerStack ?? true;
  const includeAria = options.includeAria ?? true;
  const includeRect = options.includeRect ?? false;

  const blocks: string[] = [];
  if (options.pageUrl?.trim()) {
    blocks.push(`Visual annotations for ${options.pageUrl.trim()}:`);
  }

  for (let i = 0; i < list.length; i += 1) {
    const ann = list[i];
    const heading = formatTargetHeading(ann.target);
    const lines: string[] = [];
    const prefix = list.length > 1 ? `${ann.index || i + 1}. ` : "";
    lines.push(`${prefix}${heading}`);

    const meta: string[] = [`selector: \`${ann.target.selector}\``];
    if (includeAria && (ann.target.ariaRole || ann.target.ariaName)) {
      const rolePart = ann.target.ariaRole ?? ann.target.tagName;
      const namePart = ann.target.ariaName ? ` "${ann.target.ariaName}"` : "";
      meta.push(`aria: ${rolePart}${namePart}`);
    }
    if (includeRect) {
      const { x, y, width, height } = ann.target.rect;
      meta.push(`rect: ${width}x${height} @ (${x}, ${y})`);
    }
    lines.push(`   ${meta.join(" · ")}`);

    if (includeOwnerStack && ann.target.ownerStack.length > 1) {
      const breadcrumb = ann.target.ownerStack
        .slice()
        .reverse()
        .map((frame) => frame.name)
        .join(" > ");
      lines.push(`   owners: ${breadcrumb}`);
    }

    const note = ann.note.trim();
    if (note) {
      lines.push(`   Note: ${note}`);
    }

    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}

let nextAnnotationSeq = 0;

export function createVisualAnnotation(
  list: readonly VisualElementAnnotation[],
  target: ElementAnnotationTarget,
  note: string,
): VisualElementAnnotation[] {
  const trimmed = note.trim();
  if (!trimmed) return [...list];
  const created: VisualElementAnnotation = {
    id: `vann-${Date.now()}-${++nextAnnotationSeq}`,
    index: list.length + 1,
    target,
    note: trimmed,
    createdAt: Date.now(),
  };
  return renumberVisualAnnotations([...list, created]);
}

export function updateVisualAnnotationNote(
  list: readonly VisualElementAnnotation[],
  id: string,
  note: string,
): VisualElementAnnotation[] {
  const trimmed = note.trim();
  if (!trimmed) return [...list];
  return list.map((item) => (item.id === id ? { ...item, note: trimmed } : item));
}

export function removeVisualAnnotation(
  list: readonly VisualElementAnnotation[],
  id: string,
): VisualElementAnnotation[] {
  return renumberVisualAnnotations(list.filter((item) => item.id !== id));
}

export function renumberVisualAnnotations(
  list: readonly VisualElementAnnotation[],
): VisualElementAnnotation[] {
  return list.map((item, idx) => (item.index === idx + 1 ? item : { ...item, index: idx + 1 }));
}
