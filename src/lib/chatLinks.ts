import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { fs, type LocalPathInfo } from "@/lib/api";
import { isLocalKey } from "@/types/target";
import { focusBrowserPage, openBrowserPage, openBrowserTab } from "@/lib/browser";
import { fileKind, openFile, openPanelFile } from "@/lib/editors";
import { validateExternalWebUrl } from "@/lib/externalUrl";
import { showPanelFile, showPanelTab } from "@/lib/panelTab";
import { fileManager } from "@/lib/platform";
import { getPrefs } from "@/lib/prefs";
import { getSessionStore } from "@/lib/sessions";
import { scrollToInOwnScroller } from "@/lib/shellScroll";
import { setActiveSwarmId } from "@/lib/swarmCommand";

export interface ChatLinkContext {
  /** The session and workspace that rendered the link, captured at render time. */
  sessionId: string;
  cwd: string;
  /** Markdown previews resolve relative links beside the document; chat uses cwd. */
  basePath?: string;
  /** Remote file source key (`cloud:...` or `machine:...`) so links open in the Right Sidebar instead of local `fs`. */
  fileSourceKey?: string;
  /** Remote workspace root passed to `openPanelFile` (e.g. `cloud.root`). */
  fileRoot?: string;
  /** Remote git source key (`cloud:...` or `machine:...`) for per-turn Review scope. */
  gitSourceKey?: string;
}

export type ChatLinkDestination =
  | { kind: "web"; href: string }
  | { kind: "application"; href: string }
  | { kind: "swarm"; href: string; swarmId: string }
  | { kind: "local"; href: string; path: string; line?: number; col?: number }
  | { kind: "anchor"; href: string }
  | { kind: "rejected"; href: string; reason: string };

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const UNC_PATH = /^(?:\\\\|\/\/)[^/\\]+[/\\][^/\\]+/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const SYSTEM_SCHEMES = new Set(["mailto", "tel"]);
const REJECTED_SCHEMES = new Set(["javascript", "data", "vbscript", "blob"]);
const ROUTED_HREF_PREFIX = "streamdown:terminalx/";
/** A routed link to a file the agent made, which is drawn as a file chip (#776). */
const CITED_FILE_HREF_PREFIX = "streamdown:terminalx-file/";
const EXTERNAL_DOCUMENT_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key",
  "odt", "ods", "odp", "rtf", "epub", "mobi",
  "zip", "gz", "bz2", "xz", "7z", "rar", "tar",
]);

/**
 * S-05 / S-25: Executable, script, bundle, shortcut, disk image, HTML, and SVG
 * extensions that must NEVER be launched via OS default handlers.
 */
const BLOCKED_EXTERNAL_EXTENSIONS = new Set([
  "app", "command", "tool", "action", "workflow", "applescript", "scpt", "scptd", "osax",
  "pkg", "mpkg", "dmg", "iso", "img", "webloc", "inetloc", "term", "terminal",
  "mobileconfig", "prefpane", "kext", "plugin", "bundle", "framework", "xpc", "service",
  "qlgenerator", "mdimporter", "saver",
  "sh", "bash", "zsh", "fish", "csh", "tcsh", "ksh", "dash",
  "py", "pyw", "rb", "pl", "pm", "php", "js", "mjs", "cjs", "ts", "mts", "cts", "lua", "awk",
  "jar", "jnlp", "desktop", "appimage", "run", "bin", "elf", "so", "dylib", "out",
  "deb", "rpm", "flatpak", "snap",
  "exe", "bat", "cmd", "com", "msi", "msp", "mst", "msu",
  "ps1", "psm1", "psd1", "vbs", "vbe", "vba", "wsf", "wsh", "hta", "scr", "pif",
  "cpl", "msc", "inf", "reg", "lnk", "url", "dll", "sys", "ocx", "drv", "scf",
  "settingcontent-ms", "appref-ms", "library-ms", "searchconnector-ms",
  "html", "htm", "xhtml", "xht", "mhtml", "mht", "shtml", "svg", "svgz", "swf", "xml", "xsl", "xslt",
]);

export const BLOCKED_EXTERNAL_PATH_MESSAGE =
  "Executable, script, bundle, HTML, and SVG files cannot be opened directly with a system application. Reveal the file in your file manager instead.";

/** Whether `path` (or any bundle ancestor segment such as `Evil.app/...`) is blocked from direct OS launch. */
export function isBlockedExternalPath(path: string): boolean {
  const clean = path.split(/[?#]/)[0] ?? "";
  for (const segment of clean.split(/[\\/]+/)) {
    if (!segment) continue;
    const dot = segment.lastIndexOf(".");
    if (dot <= 0 || dot === segment.length - 1) continue;
    const ext = segment.slice(dot + 1).toLowerCase();
    if (BLOCKED_EXTERNAL_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

/** Keep untrusted destinations inert while Streamdown sanitises the Markdown AST. */
export function routedChatHref(href: string): string {
  return `${ROUTED_HREF_PREFIX}${encodeURIComponent(href)}`;
}

/** Routed like any chat link, and drawn as the chip of a file the agent made. */
export function citedFileHref(href: string): string {
  return `${CITED_FILE_HREF_PREFIX}${encodeURIComponent(href)}`;
}

export function isCitedFileHref(href: string | undefined): boolean {
  return !!href?.startsWith(CITED_FILE_HREF_PREFIX);
}

export function originalChatHref(href: string): string {
  if (href.startsWith(ROUTED_HREF_PREFIX)) return decodeOnce(href.slice(ROUTED_HREF_PREFIX.length));
  if (href.startsWith(CITED_FILE_HREF_PREFIX)) return decodeOnce(href.slice(CITED_FILE_HREF_PREFIX.length));
  return href;
}

/** Marks the link a Codex file citation made (`codexCitations.ts`), whose destination is routed already. */
export const CITATION_DATA = "codexFileCitation";

type MarkdownNode = { type?: string; url?: string; title?: string; identifier?: string; data?: Record<string, unknown>; children?: MarkdownNode[]; [key: string]: unknown };
export function routeMarkdownLinks() {
  return (tree: MarkdownNode) => {
    const definitions = new Map<string, { url: string; title?: string }>();
    const collect = (node: MarkdownNode) => {
      if (node.type === "definition" && node.identifier && typeof node.url === "string") {
        const identifier = node.identifier.toUpperCase();
        if (!definitions.has(identifier)) definitions.set(identifier, { url: node.url, title: node.title });
      }
      node.children?.forEach(collect);
    };
    collect(tree);
    const walk = (node: MarkdownNode) => {
      if (node.type === "link" && typeof node.url === "string") {
        if (!node.data?.[CITATION_DATA]) node.url = routedChatHref(node.url);
      } else if (node.type === "linkReference" && node.identifier) {
        const definition = definitions.get(node.identifier.toUpperCase());
        if (definition) {
          node.type = "link";
          node.url = routedChatHref(definition.url);
          node.title = definition.title;
          delete node.identifier;
          delete node.label;
          delete node.referenceType;
        }
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fileUrlPath(href: string): { path: string; line?: number; col?: number } | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "file:") return null;
    // Parse only raw URL syntax. An encoded # or colon belongs to the filename.
    const at = url.hash ? splitHashLineReference(url.hash) : {};
    let rawPath = url.pathname;
    const suffix = splitColonLineReference(rawPath);
    rawPath = suffix.path;
    let path = decodeOnce(rawPath);
    if (url.host && url.host !== "localhost") path = `//${url.host}${path}`;
    // WHATWG file URLs spell Windows drives as /C:/..., while Path expects C:/....
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    return { path, line: at.line ?? suffix.line, col: at.col ?? suffix.col };
  } catch {
    return null;
  }
}

function splitHashLineReference(raw: string): { line?: number; col?: number } {
  const hash = raw.match(/^#L(\d+)(?:(?::|C)(\d+))?$/i);
  return hash ? { line: Number(hash[1]), col: hash[2] ? Number(hash[2]) : undefined } : {};
}

function splitColonLineReference(raw: string): { path: string; line?: number; col?: number } {
  const lineAndColumn = raw.match(/^(.*):(\d+):(\d+)$/);
  if (lineAndColumn?.[1]) return { path: lineAndColumn[1], line: Number(lineAndColumn[2]), col: Number(lineAndColumn[3]) };
  const line = raw.match(/^(.*):(\d+)$/);
  if (line?.[1]) return { path: line[1], line: Number(line[2]) };
  return { path: raw };
}

function splitPathLineReference(raw: string): { path: string; line?: number; col?: number } {
  const hashAt = raw.match(/^(.*)(#L\d+(?:(?::|C)\d+)?)$/i);
  if (hashAt) return { path: decodeOnce(hashAt[1]), ...splitHashLineReference(hashAt[2]) };
  const suffix = splitColonLineReference(raw);
  return { ...suffix, path: decodeOnce(suffix.path) };
}

/** Parse without touching the filesystem. URL ports are classified before file line suffixes. */
export function parseChatLink(href: string): ChatLinkDestination {
  const trimmed = href.trim();
  if (!trimmed) return { kind: "rejected", href, reason: "This link has no destination." };
  if (trimmed === "streamdown:incomplete-link") return { kind: "rejected", href, reason: "This link is not complete yet." };
  if (trimmed.startsWith("#")) return { kind: "anchor", href: trimmed };
  if (/^https?:\/\//i.test(trimmed)) {
    const validated = validateExternalWebUrl(trimmed, { allowHttp: true });
    if (!validated) return { kind: "rejected", href, reason: "This web link is invalid or not allowed." };
    return { kind: "web", href: trimmed };
  }

  const scheme = trimmed.match(SCHEME)?.[1]?.toLowerCase();
  if (scheme === "terminalx") {
    const swarmMatch = trimmed.match(/^terminalx:\/\/swarm\/([A-Za-z0-9._-]+)\/?(?:[?#].*)?$/i);
    if (swarmMatch?.[1]) {
      return { kind: "swarm", href: trimmed, swarmId: decodeOnce(swarmMatch[1]) };
    }
    if (/^terminalx:\/\/swarm\/?(?:[?#].*)?$/i.test(trimmed)) {
      return { kind: "swarm", href: trimmed, swarmId: "" };
    }
  }
  if (scheme === "sidecar" && /^sidecar:\/\/swarm\/swarm_board\/?(?:[?#].*)?$/i.test(trimmed)) {
    return { kind: "swarm", href: trimmed, swarmId: "" };
  }
  if (scheme === "file") {
    const file = fileUrlPath(trimmed);
    if (file == null) return { kind: "rejected", href, reason: "This file URL is invalid." };
    return { kind: "local", href: trimmed, ...file };
  }
  // A drive prefix is a path, not an application scheme.
  if (WINDOWS_ABSOLUTE.test(trimmed) || UNC_PATH.test(trimmed)) {
    const at = splitPathLineReference(trimmed);
    return { kind: "local", href: trimmed, ...at };
  }
  if (scheme) {
    if (REJECTED_SCHEMES.has(scheme)) return { kind: "rejected", href, reason: `Links using ${scheme}: are not allowed.` };
    if (SYSTEM_SCHEMES.has(scheme)) {
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
        return { kind: "rejected", href, reason: "This application link contains invalid control characters." };
      }
      return { kind: "application", href: trimmed };
    }
    const suffix = splitColonLineReference(trimmed);
    if (suffix.line != null && !trimmed.slice(scheme.length + 1).startsWith("//")) {
      return { kind: "local", href: trimmed, ...suffix, path: decodeOnce(suffix.path) };
    }
    return { kind: "rejected", href, reason: `No supported handler is configured for ${scheme}: links.` };
  }
  const at = splitPathLineReference(trimmed);
  return { kind: "local", href: trimmed, ...at };
}

function normalizePosix(raw: string): string {
  return raw.replace(/\\/g, "/");
}

function collapseRelative(parts: string[]): string | null {
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

/** `path` without the slashes at its end. Counted from there: `/\/+$/` begins anew at every slash of a long row of them. */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

/** Resolve a chat file path inside a remote/cloud workspace without touching the local PC filesystem. */
function resolveRemoteChatPath(destinationPath: string, context: ChatLinkContext): LocalPathInfo {
  const raw = normalizePosix(destinationPath).trim();
  if (!raw || raw.includes("\0") || WINDOWS_ABSOLUTE.test(destinationPath.trim()) || UNC_PATH.test(destinationPath.trim())) {
    throw new Error("This file is outside the workspace.");
  }
  const rootPath = withoutTrailingSlashes(normalizePosix(context.cwd || ""));
  const basePath = withoutTrailingSlashes(normalizePosix(context.basePath ?? context.cwd ?? ""));
  const trailingSlash = raw.endsWith("/") && raw.length > 1;
  const cleanRaw = withoutTrailingSlashes(raw);

  let rel: string | null = null;
  if (cleanRaw.startsWith("/")) {
    if (rootPath && rootPath !== "/") {
      if (cleanRaw === rootPath) rel = "";
      else if (cleanRaw.startsWith(`${rootPath}/`)) rel = collapseRelative(cleanRaw.slice(rootPath.length + 1).split("/"));
      else throw new Error("This file is outside the workspace.");
    } else {
      rel = collapseRelative(cleanRaw.replace(/^\/+/, "").split("/"));
    }
  } else {
    let baseRel = "";
    if (basePath && rootPath && basePath !== rootPath && basePath.startsWith(`${rootPath}/`)) {
      baseRel = basePath.slice(rootPath.length + 1);
    }
    const combined = baseRel ? `${baseRel}/${cleanRaw}` : cleanRaw;
    rel = collapseRelative(combined.split("/"));
  }

  if (rel === null) throw new Error("This file is outside the workspace.");
  const fullPath = rootPath ? (rel ? `${rootPath}/${rel}` : rootPath) : `/${rel}`;
  const kind: "file" | "directory" = trailingSlash || !rel ? "directory" : "file";
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  const text = kind === "file" && fileKind(rel) === "text" && !EXTERNAL_DOCUMENT_EXTENSIONS.has(ext);
  return {
    path: fullPath,
    root: context.fileRoot ?? context.cwd,
    rel,
    kind,
    text,
  };
}

function isRemoteChatContext(context: ChatLinkContext): boolean {
  return Boolean(context.fileSourceKey || !isLocalKey(context.sessionId));
}

export async function inspectChatFile(destination: Extract<ChatLinkDestination, { kind: "local" }>, context: ChatLinkContext): Promise<LocalPathInfo> {
  if (isRemoteChatContext(context)) {
    return resolveRemoteChatPath(destination.path, context);
  }
  return fs.inspectPath(context.basePath ?? context.cwd, destination.path);
}

function canOpenInternally(info: LocalPathInfo): boolean {
  if (info.kind !== "file") return false;
  const ext = info.rel.split(".").pop()?.toLowerCase() ?? "";
  return fileKind(info.rel) !== "text" || (info.text && !EXTERNAL_DOCUMENT_EXTENSIONS.has(ext));
}

/**
 * Sent from a link to a place in the transcript that is not drawn: a chat
 * draws only the turns near its view (#727), and the one the link is in looks
 * for the place among the rest. `detail` is the element id, or `{ id, turnKey }`
 * when transcript search knows which turn to mount without drawing the whole log.
 */
export const SEEK_ANCHOR_EVENT = "terminalx:seek-anchor";

/** The element with this id under `root`, without building a selector from it. */
export function elementWithId(root: ParentNode, id: string): HTMLElement | null {
  for (const node of root.querySelectorAll<HTMLElement>("[id]")) if (node.id === id) return node;
  return null;
}

/** The default route for one real click/keyboard activation. `from`: the link itself, where it is on screen. */
export async function openChatLink(destination: ChatLinkDestination, context: ChatLinkContext, from?: Element | null): Promise<void> {
  if (destination.kind === "web") {
    const browser = getPrefs().linkBrowser;
    // The rendered link owns the chooser; never silently open a browser in ask mode.
    if (browser !== "ask") await openChatLinkInBrowser(destination, context, browser);
    return;
  }
  if (destination.kind === "application") {
    await openUrl(destination.href);
    return;
  }
  if (destination.kind === "swarm") {
    if (destination.swarmId) {
      setActiveSwarmId(destination.swarmId, { explicit: true, sessionId: context.sessionId });
    }
    showPanelTab("swarm");
    return;
  }
  if (destination.kind === "anchor") {
    const id = destination.href.slice(1);
    // The link's own chat first: every open tab's chat is in the document, and their ids can be the same.
    const chat = from?.closest("[data-chat-scroller]");
    const target = (chat && elementWithId(chat, id)) ?? document.getElementById(id);
    // Within the transcript only: a plain scrollIntoView() also scrolls every ancestor it can.
    if (target) scrollToInOwnScroller(target);
    else from?.dispatchEvent(new CustomEvent(SEEK_ANCHOR_EVENT, { bubbles: true, detail: id }));
    return;
  }
  if (destination.kind === "rejected") throw new Error(destination.reason);

  const info = await inspectChatFile(destination, context);
  if (info.kind === "directory") {
    if (isRemoteChatContext(context)) {
      showPanelTab("files");
      return;
    }
    if (isBlockedExternalPath(info.path)) throw new Error(BLOCKED_EXTERNAL_PATH_MESSAGE);
    await fs.openPath(info.path);
  } else if (canOpenInternally(info)) {
    await openChatLinkInternally(destination, context, info);
  } else if (isRemoteChatContext(context)) {
    // Remote non-text/binary documents cannot be launched with local OS handlers; open the Files sidebar instead.
    showPanelTab("files");
  } else {
    if (isBlockedExternalPath(info.path)) throw new Error(BLOCKED_EXTERNAL_PATH_MESSAGE);
    await fs.openPath(info.path);
  }
}

function isLocalSessionId(sessionId: string): boolean {
  return !sessionId.startsWith("checkout:") && isLocalKey(sessionId);
}

export async function openChatLinkInBrowser(destination: ChatLinkDestination, context: ChatLinkContext, browser: "terminalx" | "system"): Promise<void> {
  if (destination.kind !== "web") throw new Error("This destination is not a website link.");
  if (browser !== "terminalx") return openUrl(destination.href);
  if (!isLocalKey(context.sessionId)) {
    // Cloud VM / remote sessions host their browser inside the Right Sidebar Desktop & Browser pane.
    showPanelTab("computer");
    return;
  }
  if (!isLocalSessionId(context.sessionId)) {
    await openBrowserTab(context.sessionId, context.cwd, destination.href);
    return;
  }
  // A local session's page opens in the side panel, so the chat stays in view. The panel opens as soon as the page
  // exists; making it the browser's front page follows on its own and never holds the panel back.
  const shownSession = getSessionStore().selectedSessionId;
  const pageId = await openBrowserPage(context.cwd, destination.href, { showInPanel: true });
  // Another session chosen meanwhile has its own panel: the page stays open without taking it over.
  if (getSessionStore().selectedSessionId === shownSession) showPanelTab("browser");
  void focusBrowserPage(pageId).catch(() => {
    // The page is open either way; only the browser's front page stays as it was.
  });
}

/**
 * Opens a file from the chat in the Right Sidebar beside the chat across both
 * Local PC and Cloud VM sessions.
 */
export function openChatFile(context: ChatLinkContext, root: string, rel: string, at?: { line: number; col?: number }, options?: { readOnly?: boolean }) {
  if (context.fileSourceKey || !isLocalKey(context.sessionId)) {
    showPanelFile(openPanelFile(context.sessionId, root, rel, at, context.fileRoot ?? (context.cwd || root), context.fileSourceKey));
    return;
  }
  const workspaceRoot = context.cwd || root;
  const open = (fn: typeof openPanelFile) =>
    options?.readOnly
      ? fn(context.sessionId, root, rel, at, workspaceRoot, undefined, options)
      : fn(context.sessionId, root, rel, at, workspaceRoot);
  if (isLocalSessionId(context.sessionId)) {
    showPanelFile(open(openPanelFile));
    return;
  }
  open(openFile);
}

export async function openChatLinkInternally(
  destination: Extract<ChatLinkDestination, { kind: "local" }>,
  context: ChatLinkContext,
  info?: LocalPathInfo,
): Promise<void> {
  const target = info ?? (await inspectChatFile(destination, context));
  if (!isRemoteChatContext(context) && target.outsideWorkspace) {
    await fs.authorizeRead?.(target.path);
  }
  openChatFile(
    context,
    target.root,
    target.rel,
    destination.line ? { line: destination.line, col: destination.col } : undefined,
    target.outsideWorkspace ? { readOnly: true } : undefined,
  );
}

export async function openChatLinkExternally(destination: ChatLinkDestination, context: ChatLinkContext, info?: LocalPathInfo): Promise<void> {
  if (destination.kind === "web" || destination.kind === "application") return openUrl(destination.href);
  if (destination.kind !== "local") throw new Error(destination.kind === "rejected" ? destination.reason : "This destination cannot be opened externally.");
  const target = info ?? (await inspectChatFile(destination, context));
  if (isRemoteChatContext(context)) {
    if (canOpenInternally(target)) openChatFile(context, target.root, target.rel, destination.line ? { line: destination.line, col: destination.col } : undefined);
    else showPanelTab("files");
    return;
  }
  if (isBlockedExternalPath(target.path)) throw new Error(BLOCKED_EXTERNAL_PATH_MESSAGE);
  await fs.openPath(target.path);
}

export function chatLinkNeedsExternalOpen(info: LocalPathInfo): boolean {
  return info.kind === "directory" || !canOpenInternally(info);
}

export async function revealChatLink(destination: ChatLinkDestination, context: ChatLinkContext, info?: LocalPathInfo): Promise<void> {
  if (destination.kind !== "local") throw new Error(`Only files can be revealed in ${fileManager}.`);
  const target = info ?? (await inspectChatFile(destination, context));
  if (isRemoteChatContext(context)) {
    showPanelTab("files");
    return;
  }
  await revealItemInDir(target.path);
}

export function chatLinkCopyValue(destination: ChatLinkDestination, info?: LocalPathInfo): string {
  return destination.kind === "local" ? (info?.path ?? destination.path) : destination.href;
}

export function chatLinkCanOpenInternally(info: LocalPathInfo): boolean {
  return canOpenInternally(info);
}
