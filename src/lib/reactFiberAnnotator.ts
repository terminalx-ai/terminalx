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

interface FiberTypeLike {
  displayName?: unknown;
  name?: unknown;
  render?: { displayName?: unknown; name?: unknown } | null;
  type?: { displayName?: unknown; name?: unknown } | null;
}

interface FiberNodeLike {
  type?: unknown;
  elementType?: unknown;
  return?: FiberNodeLike | null;
  _debugOwner?: FiberNodeLike | null;
  _debugSource?: DebugSourceLike | null;
}

const DEFAULT_MAX_DEPTH = 48;
const DEFAULT_MAX_OWNER_FRAMES = 8;
const MAX_TEXT_PREVIEW = 80;

const IMPLICIT_ROLES: Record<string, string> = {
  a: "link",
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
  section: "region",
  select: "combobox",
  table: "table",
  textarea: "textbox",
  ul: "list",
};

const INTERNAL_COMPONENT_NAMES = new Set([
  "Anonymous",
  "Fragment",
  "Profiler",
  "StrictMode",
  "Suspense",
  "ContextProvider",
  "ContextConsumer",
  "Provider",
  "Consumer",
]);

function normalizeSourcePath(fileName: string, stripPathPrefix?: string): string {
  const normalized = fileName.replace(/\\/g, "/").trim();
  if (!stripPathPrefix) return normalized;
  const cleanPrefix = stripPathPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
  if (cleanPrefix && normalized.startsWith(`${cleanPrefix}/`)) {
    return normalized.slice(cleanPrefix.length + 1);
  }
  return normalized;
}

function readDebugSource(
  fiber: FiberNodeLike | null | undefined,
  stripPathPrefix?: string,
): FiberSourceLocation | null {
  const raw = fiber?._debugSource;
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.fileName !== "string" || !raw.fileName.trim()) return null;
  if (typeof raw.lineNumber !== "number" || !Number.isFinite(raw.lineNumber) || raw.lineNumber < 1) {
    return null;
  }
  const col =
    typeof raw.columnNumber === "number" && Number.isFinite(raw.columnNumber) && raw.columnNumber >= 0
      ? Math.trunc(raw.columnNumber)
      : null;
  return {
    fileName: normalizeSourcePath(raw.fileName, stripPathPrefix),
    lineNumber: Math.trunc(raw.lineNumber),
    ...(col != null ? { columnNumber: col } : {}),
  };
}

function readComponentName(typeValue: unknown): string | null {
  if (!typeValue || typeof typeValue === "string") return null;
  if (typeof typeValue === "function" || typeof typeValue === "object") {
    const candidate = typeValue as FiberTypeLike;
    const direct =
      (typeof candidate.displayName === "string" && candidate.displayName.trim()) ||
      (typeof candidate.name === "string" && candidate.name.trim()) ||
      (typeof candidate.render?.displayName === "string" && candidate.render.displayName.trim()) ||
      (typeof candidate.render?.name === "string" && candidate.render.name.trim()) ||
      (typeof candidate.type?.displayName === "string" && candidate.type.displayName.trim()) ||
      (typeof candidate.type?.name === "string" && candidate.type.name.trim()) ||
      null;
    if (!direct || INTERNAL_COMPONENT_NAMES.has(direct)) return null;
    return direct;
  }
  return null;
}

function findFiberOnElement(element: Element): FiberNodeLike | null {
  const record = element as unknown as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
      const value = record[key];
      if (value && typeof value === "object") {
        return value as FiberNodeLike;
      }
    }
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
  if (explicit) return explicit;

  const tag = element.tagName.toLowerCase();
  if (tag === "a" && !element.hasAttribute("href")) return null;
  if (tag === "input") {
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    if (inputType === "checkbox") return "checkbox";
    if (inputType === "radio") return "radio";
    if (inputType === "button" || inputType === "submit" || inputType === "reset") return "button";
    if (inputType === "search") return "searchbox";
    return "textbox";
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
  if (labelledBy && element.ownerDocument) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return collapseWhitespace(parts.join(" "));
    }
  }

  const alt = collapseWhitespace(element.getAttribute("alt"));
  if (alt) return alt;

  const title = collapseWhitespace(element.getAttribute("title"));
  if (title) return title;

  const placeholder = collapseWhitespace(element.getAttribute("placeholder"));
  if (placeholder) return placeholder;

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
 * `_debugSource`, owner stack, CSS selector, ARIA role/name, and bounding rect.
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
    // 1. Immediate host element source (often points to the JSX call site inside the owner component).
    source = readDebugSource(startingFiber, stripPathPrefix);

    // 2. Walk `_debugOwner` first for accurate logical React component ownership.
    const seenOwners = new WeakSet<object>();
    let ownerCursor: FiberNodeLike | null | undefined = startingFiber._debugOwner;
    let ownerSteps = 0;

    while (ownerCursor && typeof ownerCursor === "object" && ownerSteps < maxDepth) {
      if (seenOwners.has(ownerCursor)) break;
      seenOwners.add(ownerCursor);
      ownerSteps += 1;

      const name = readComponentName(ownerCursor.type) ?? readComponentName(ownerCursor.elementType);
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

      ownerCursor = ownerCursor._debugOwner;
    }

    // 3. Walk `.return` tree to fill missing component name / source / ancestor stack.
    const seenReturn = new WeakSet<object>();
    let cursor: FiberNodeLike | null | undefined = startingFiber;
    let steps = 0;

    while (cursor && typeof cursor === "object" && steps < maxDepth) {
      if (seenReturn.has(cursor)) break;
      seenReturn.add(cursor);
      steps += 1;

      const name = readComponentName(cursor.type) ?? readComponentName(cursor.elementType);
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

      cursor = cursor.return;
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
 * Build a self-contained JavaScript IIFE suitable for Chrome DevTools Protocol
 * `Runtime.evaluate({ expression, returnByValue: true })`.
 *
 * When `x` and `y` are given, inspects `document.elementFromPoint(x, y)`.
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
    const norm = String(fileName).replace(/\\\\/g, "/").trim();
    if (!cfg.stripPathPrefix) return norm;
    const prefix = String(cfg.stripPathPrefix).replace(/\\\\/g, "/").replace(/\\/+$/, "");
    return prefix && norm.startsWith(prefix + "/") ? norm.slice(prefix.length + 1) : norm;
  };

  const readSource = (fiber) => {
    const raw = fiber && fiber._debugSource;
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.fileName !== "string" || !raw.fileName.trim()) return null;
    if (typeof raw.lineNumber !== "number" || !Number.isFinite(raw.lineNumber) || raw.lineNumber < 1) return null;
    const out = { fileName: normalizePath(raw.fileName), lineNumber: Math.trunc(raw.lineNumber) };
    if (typeof raw.columnNumber === "number" && Number.isFinite(raw.columnNumber) && raw.columnNumber >= 0) {
      out.columnNumber = Math.trunc(raw.columnNumber);
    }
    return out;
  };

  const readName = (t) => {
    if (!t || typeof t === "string") return null;
    if (typeof t === "function" || typeof t === "object") {
      const direct =
        (typeof t.displayName === "string" && t.displayName.trim()) ||
        (typeof t.name === "string" && t.name.trim()) ||
        (t.render && typeof t.render.displayName === "string" && t.render.displayName.trim()) ||
        (t.render && typeof t.render.name === "string" && t.render.name.trim()) ||
        (t.type && typeof t.type.displayName === "string" && t.type.displayName.trim()) ||
        (t.type && typeof t.type.name === "string" && t.type.name.trim()) ||
        null;
      return direct && !INTERNAL.has(direct) ? direct : null;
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
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && !el.hasAttribute("href")) return null;
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    return IMPLICIT_ROLES[tag] || null;
  };

  const resolveAriaName = (el) => {
    const direct = collapse(el.getAttribute("aria-label"));
    if (direct) return direct;
    const labelledBy = el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim();
    if (labelledBy && el.ownerDocument) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const node = el.ownerDocument.getElementById(id);
        return node && node.textContent ? node.textContent.trim() : "";
      }).filter(Boolean);
      if (parts.length) return collapse(parts.join(" "));
    }
    return (
      collapse(el.getAttribute("alt")) ||
      collapse(el.getAttribute("title")) ||
      collapse(el.getAttribute("placeholder")) ||
      collapse(el.textContent)
    );
  };

  let el = null;
  if (cfg.x !== null && cfg.y !== null && typeof document.elementFromPoint === "function") {
    el = document.elementFromPoint(cfg.x, cfg.y);
  } else if (cfg.selector) {
    el = document.querySelector(cfg.selector);
  } else {
    el = document.activeElement;
  }
  if (!el || el.nodeType !== 1) return null;

  let startFiber = null;
  for (const key of Object.keys(el)) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
      const val = el[key];
      if (val && typeof val === "object") { startFiber = val; break; }
    }
  }

  let componentName = null;
  let source = startFiber ? readSource(startFiber) : null;
  const ownerStack = [];

  if (startFiber) {
    const seenOwners = new WeakSet();
    let owner = startFiber._debugOwner;
    let oSteps = 0;
    while (owner && typeof owner === "object" && oSteps < cfg.maxDepth) {
      if (seenOwners.has(owner)) break;
      seenOwners.add(owner);
      oSteps += 1;
      const name = readName(owner.type) || readName(owner.elementType);
      const src = readSource(owner);
      if (name) {
        if (!componentName) componentName = name;
        if (ownerStack.length < cfg.maxOwnerFrames) ownerStack.push({ name, source: src });
      }
      if (!source && src) source = src;
      owner = owner._debugOwner;
    }

    const seenReturn = new WeakSet();
    let cur = startFiber;
    let steps = 0;
    while (cur && typeof cur === "object" && steps < cfg.maxDepth) {
      if (seenReturn.has(cur)) break;
      seenReturn.add(cur);
      steps += 1;
      const name = readName(cur.type) || readName(cur.elementType);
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
      cur = cur.return;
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
      x: Math.round(rawRect.left),
      y: Math.round(rawRect.top),
      width: Math.round(rawRect.width),
      height: Math.round(rawRect.height),
    },
  };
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
