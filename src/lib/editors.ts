import { useSyncExternalStore } from "react";
import { recordRecentFile } from "@/lib/recentFiles";
import { confirmInApp } from "@/lib/confirm";
import { holdQuit } from "@/lib/quitWarning";
import mediaTypes from "./mediaTypes.json";
import { extOf, fileName, isAbsolute } from "@/lib/paths";
import { showPanelFile } from "@/lib/panelTab";
import type { ChangeRange } from "./changes";
import { api, type PrAssociation } from "./api";
import { discardStashedBuffers } from "@/lib/workspaceFiles";
import { clearSelectedReview, selectSessionTab } from "@/lib/terminal";
import { isLocalKey } from "@/types/target";

/**
 * A session's files, diffs, pull requests, conflicts, check logs, artifacts
 * and attachments are tabs of its right panel, beside its chat. A cloud
 * workspace's files and a checkout's reviews (no session) stay in the editor
 * pane, and so does all of it where a session has no panel. Nothing here persists unsaved text. Tabs
 * restore their locations after restart; files come back from disk and
 * unsaved buffers are guarded on close.
 */
export type ViewMode = "source" | "preview";

export type FileKind = "text" | "image" | "audio" | "video";

/** Decoder support is runtime-dependent; recognized media never enters a text buffer. SVG stays source. */
export function fileKind(rel: string): FileKind {
  const format = mediaTypes[extOf(rel) as keyof typeof mediaTypes];
  return format?.kind === "image" || format?.kind === "audio" || format?.kind === "video" ? format.kind : "text";
}

interface EditorBase {
  id: string;
  created?: string;
  sessionId: string;
  /** Session workspace captured when the file was opened; browser links stay scoped here. */
  workspaceRoot: string;
  /** Absolute project root the relative path hangs off. */
  root: string;
  /**
   * The file source (lib/workspaceFiles) for a cloud workspace's file; the
   * local checkout at `root` when absent.
   */
  source?: string;
  rel: string;
  name: string;
  dirty: boolean;
  /** Text mode only; media surfaces are always read-only. */
  viewMode: ViewMode;
  /** Set to scroll to a place; bumped `nonce` re-fires it on a re-open. */
  jump?: { line: number; col?: number; nonce: number };
}

export interface FileEditorEntry extends EditorBase {
  kind: FileKind;
  /**
   * When `"panel"`, this file belongs to the right side panel's own top tab strip
   * rather than the center workspace tab strip or center `EditorSplit` pane.
   */
  placement?: "panel";
  /**
   * Optional direct image source (`data:`, `blob:`, `http(s):`, or `asset:`) for
   * previewing inline chat images in the Right Panel without requiring a workspace file path.
   */
  previewSrc?: string;
  /**
   * A file attached to a sent message (PRO-290, screen 03.22): read-only,
   * with Copy and Download in place of Save. `root` is the session's
   * attachments folder, `rel` is `<folder>/<name>`.
   */
  attachment?: AttachmentInfo;
  /** Opened read-only (e.g. a file linked outside registered workspaces). */
  readOnly?: boolean;
}

export interface AttachmentInfo {
  /** The absolute stored path (`FileRef.path`). */
  path: string;
  /** When the message carrying it was sent (its `messageTs`), for "on your message · HH:MM". */
  sentAt?: string;
}
export type DiffMode = "diff" | "entire" | "preview" | "edit";
export interface DiffEditorEntry extends EditorBase {
  kind: "diff";
  diff: {
    scope: "turn" | "all";
    range: ChangeRange | null;
    oldPath?: string;
    /** A live workspace comparison can be explicitly refreshed. Turn snapshots stay fixed. */
    target?: string | null;
    uncommitted?: boolean;
    /** The fixed snapshot's name in the tab title ("Turn", "Commit 5be01f4"); chips from historical turns must not say "Latest turn". */
    turnLabel?: string;
    mode: DiffMode;
    /**
     * One review tab for the whole scope (PRO-392): every changed file stacked, `rel` being the file it was last opened
     * on, and `focus` bumped to scroll to it again on a re-open.
     */
    stack?: boolean;
    focus?: number;
  };
}
export interface PrEditorEntry extends EditorBase { kind: "pr"; pr: PrAssociation }
/** A conflicted file of a merge in progress, resolved one conflict at a time (PRO-293). */
export interface ConflictEditorEntry extends EditorBase {
  kind: "conflict";
  conflict: {
    /** The merge it was opened for: HEAD and the commit being merged. Another merge is not this tab's. */
    head: string;
    mergeHead: string;
    /** Conflicts left in the file at the latest read, for the tab's title. */
    conflicts: number;
  };
}
/**
 * A file attached to a sent message (PRO-290, screen 03.22), open in a tab of
 * its session's right panel, like a diff or a pull request.
 * `media` is how its content is drawn (text in the editor, or a media surface).
 */
export interface AttachmentEditorEntry extends EditorBase {
  kind: "attachment";
  media: FileKind;
  attachment: AttachmentInfo;
}
/**
 * A pull request check's log, open in a tab of its session's right panel
 * (PRO-394, design 05.09). It holds the check as it was when opened; the tab reads the
 * log itself. Not kept across a restart: a log is read fresh from GitHub.
 */
export interface CheckLogEditorEntry extends EditorBase {
  kind: "checkLog";
  check: {
    prUrl: string;
    prNumber: number;
    name: string;
    url: string;
    state: string;
    runId: number;
    jobId: number | null;
    startedAt?: string | null;
    completedAt?: string | null;
    summary?: string | null;
  };
  /** How many of the pull request's checks were failing when it was opened, for the hand-off bar. */
  failures: number;
  /** True when opened from a cloud workspace PR (D6: no local `gh` checkout available). */
  cloud?: boolean;
}
/**
 * A local artifact published in a session (PRO-245), opened full-size in a
 * tab of the right panel.
 */
export interface ArtifactEditorEntry extends EditorBase {
  kind: "artifact";
  artifact: {
    sessionId: string;
    slug: string;
    title: string;
    version?: number | null;
  };
}
export type EditorEntry = FileEditorEntry | DiffEditorEntry | PrEditorEntry | ConflictEditorEntry | AttachmentEditorEntry | CheckLogEditorEntry | ArtifactEditorEntry;
export type ReviewEditorEntry = DiffEditorEntry | PrEditorEntry | ConflictEditorEntry | AttachmentEditorEntry | CheckLogEditorEntry | ArtifactEditorEntry;
export function isReviewEditor(entry: EditorEntry): entry is ReviewEditorEntry {
  return entry.kind === "diff" || entry.kind === "pr" || entry.kind === "conflict" || entry.kind === "attachment" || entry.kind === "checkLog" || entry.kind === "artifact";
}

/**
 * Files always open inside the Right Sidebar (`RightPanel`), never as center
 * chat tabs, consistently across both Local PC and Cloud VM sessions.
 */
export function hasFileTabs(_sessionId: string): boolean {
  return false;
}

/** Whether an editor entry belongs to the right side panel's top tab strip. */
export function isPanelEditor(entry: EditorEntry): entry is FileEditorEntry & { placement: "panel" } {
  return !isReviewEditor(entry) && entry.placement === "panel";
}

/** An editor the right side panel draws as one of its tabs. */
export type PanelTabEntry = FileEditorEntry | ReviewEditorEntry;
/**
 * Whether an entry is a tab of its session's right panel: a panel file, or a
 * review. A checkout with no session draws its reviews in the editor pane.
 */
export function isPanelTabEntry(entry: EditorEntry): entry is PanelTabEntry {
  return isPanelEditor(entry) || (isReviewEditor(entry) && !entry.sessionId.startsWith("checkout:"));
}

/**
 * A file a local session opened: a tab in the session's tab strip, beside the
 * chat tab and never over it (PRO-402). A cloud workspace's file (`source`),
 * a cloud session's and a checkout's stay in the editor pane (`EditorSplit`).
 * Right-panel files (`placement === "panel"`) stay in the right side panel.
 */
export function isFileTab(entry: EditorEntry): boolean {
  return !isReviewEditor(entry) && entry.placement !== "panel" && !entry.source && hasFileTabs(entry.sessionId);
}

/** An editor that can be a tab of its session: a review, or a file. */
export type TabEditorEntry = ReviewEditorEntry | FileEditorEntry;
/** Whether the editor is a tab of its session: a review, or a local session's file. */
export function isTabEditor(entry: EditorEntry): boolean {
  return isReviewEditor(entry) || isFileTab(entry);
}

/** An attachment tab as the file surfaces draw it: a read-only file with the attachment toolbar. */
export function attachmentFile(entry: AttachmentEditorEntry): FileEditorEntry {
  const { media, ...rest } = entry;
  return { ...rest, kind: media };
}

const REVIEW_TABS_KEY = "terminalx:review-tabs:v1";

/** Persist only locators, never snapshot contents, PR bodies or unsaved buffers. */
export function serializeReviewTabs(value: Pick<State, "editors" | "active" | "collapsed">): string {
  return JSON.stringify({
    editors: value.editors.filter(isTabEditor).map((e) => ({ ...e, dirty: false, jump: undefined })),
    active: value.active,
    collapsed: value.collapsed,
  });
}

export function restoreReviewTabs(raw: string | null): Pick<State, "editors" | "active" | "collapsed"> {
  const empty = { editors: [], active: {}, collapsed: {} };
  try {
    const saved = JSON.parse(raw ?? "null");
    if (!saved || !Array.isArray(saved.editors)) return empty;
    const editors: EditorEntry[] = [];
    for (const e of saved.editors) {
      if (!e || ![e.id, e.sessionId, e.root, e.workspaceRoot, e.rel, e.name].every((s) => typeof s === "string")) continue;
      if (e.source || !e.root || editors.some((known) => known.id === e.id)) continue;
      if (e.kind === "diff") {
        const d = e.diff;
        if (!d || !["turn", "all"].includes(d.scope) || !["diff", "entire", "preview", "edit"].includes(d.mode)) continue;
        if (!d.range || typeof d.range.base !== "string" || !(d.range.head === null || typeof d.range.head === "string")) continue;
        if (d.oldPath !== undefined && (typeof d.oldPath !== "string" || !reviewPath(e.root, d.oldPath))) continue;
        if (!reviewPath(e.root, e.rel)) continue;
        if (d.target != null && typeof d.target !== "string") continue;
        if (d.turnLabel !== undefined && typeof d.turnLabel !== "string") continue;
        if (d.stack !== undefined && typeof d.stack !== "boolean") continue;
        editors.push({ ...e, created: typeof e.created === "string" ? e.created : undefined, dirty: false, jump: undefined, viewMode: "source", diff: { ...d, mode: d.mode === "edit" ? "diff" : d.mode } });
      } else if (e.kind === "pr" && e.pr?.scope?.kind === "local" && typeof e.pr.scope.cwd === "string"
        && typeof e.pr.url === "string" && typeof e.pr.head === "string" && Number.isSafeInteger(e.pr.number) && e.pr.number > 0) {
        editors.push({ ...e, created: typeof e.created === "string" ? e.created : undefined, dirty: false, jump: undefined });
      } else if (e.kind === "attachment" && ["text", "image", "audio", "video"].includes(e.media) && typeof e.attachment?.path === "string"
        && reviewPath(e.root, e.rel) && e.attachment.path === `${e.root}/${e.rel}` && (e.attachment.sentAt === undefined || typeof e.attachment.sentAt === "string")) {
        editors.push({ id: e.id, sessionId: e.sessionId, workspaceRoot: e.workspaceRoot, root: e.root, rel: e.rel, name: e.name, created: typeof e.created === "string" ? e.created : undefined,
          dirty: false, viewMode: e.viewMode === "preview" ? "preview" : "source", kind: "attachment", media: e.media, attachment: { path: e.attachment.path, ...(e.attachment.sentAt ? { sentAt: e.attachment.sentAt } : {}) } });
      } else if (["text", "image", "audio", "video"].includes(e.kind) && !e.attachment && hasFileTabs(e.sessionId) && reviewPath(e.root, e.rel) === e.rel) {
        // A session's file tab: where the file is, never what was typed in it.
        editors.push({ id: e.id, sessionId: e.sessionId, workspaceRoot: e.workspaceRoot, root: e.root, rel: e.rel, name: e.name, created: typeof e.created === "string" ? e.created : undefined,
          dirty: false, viewMode: e.viewMode === "preview" ? "preview" : "source", kind: e.kind });
      } else if (e.kind === "conflict" && reviewPath(e.root, e.rel) && e.conflict && isCommit(e.conflict.head) && isCommit(e.conflict.mergeHead)
        && Number.isSafeInteger(e.conflict.conflicts) && e.conflict.conflicts >= 0) {
        const { head, mergeHead, conflicts } = e.conflict;
        editors.push({ ...e, created: typeof e.created === "string" ? e.created : undefined, dirty: false, jump: undefined, viewMode: "source", name: conflictTabName(e.rel, conflicts), conflict: { head, mergeHead, conflicts } });
      }
    }
    const active: State["active"] = {};
    const collapsed: State["collapsed"] = {};
    for (const e of editors) {
      active[e.sessionId] = editors.some((tab) => tab.sessionId === e.sessionId && tab.id === saved.active?.[e.sessionId]) ? saved.active[e.sessionId] : null;
      collapsed[e.sessionId] = saved.collapsed?.[e.sessionId] === true;
    }
    return { editors, active, collapsed };
  } catch { return empty; }
}

const isCommit = (value: unknown) => typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value);

/** Which region took the last click or focus, so ⌘W closes the right thing: the chats, or the files and reviews beside them. */
export type Region = "chat" | "editor";

interface State {
  editors: EditorEntry[];
  /** session id → the editor shown in the pane */
  active: Record<string, string | null>;
  /** session id → pane hidden while its editors stay open */
  collapsed: Record<string, boolean>;
  lastFocused: Region;
}

let state: State = { ...restoreReviewTabs((() => {
  try { return localStorage.getItem(REVIEW_TABS_KEY); } catch { return null; }
})()), lastFocused: "chat" };
const listeners = new Set<() => void>();
const PERSIST_DEBOUNCE_MS = 150;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let lastPersistedReviewTabs: string | null = null;

/** Immediately write any pending debounced review-tab state to `localStorage`. */
export function flushReviewTabsPersistence(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const serialized = serializeReviewTabs(state);
  if (serialized === lastPersistedReviewTabs) return;
  lastPersistedReviewTabs = serialized;
  try { localStorage.setItem(REVIEW_TABS_KEY, serialized); } catch { /* Optional persistence. */ }
}

function scheduleReviewTabsPersist(): void {
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(flushReviewTabsPersistence, PERSIST_DEBOUNCE_MS);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushReviewTabsPersistence);
  window.addEventListener("beforeunload", flushReviewTabsPersistence);
}

let quitHold: { warning: string; release: () => void } | null = null;

/** The names of the files with unsaved changes in this window, or in one of its sessions; a file open twice once. */
export function unsavedFiles(sessionId?: string): string[] {
  const dirty = state.editors.filter((e) => e.dirty && (sessionId === undefined || e.sessionId === sessionId));
  return [...new Map(dirty.map((e) => [`${e.root}/${e.rel}`, fileName(e.rel)])).values()];
}

/**
 * What a restart now would lose, in words for the person, or null. Asked of
 * the backend, because each window knows its own unsaved files only. It also
 * names other work that quitting asks about, such as a clean-up under way.
 */
export async function unsavedAnywhere(): Promise<string | null> {
  const here = quitHold?.warning ?? null;
  try {
    return (await api.quitWarning()) ?? here;
  } catch {
    return here;
  }
}

/** What a person is told before these files' unsaved changes go, or null when there are none. */
export function unsavedWarning(names: string[]): string | null {
  const listed = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  return !names.length ? null
    : names.length === 1 ? `${names[0]} has unsaved changes. They are lost unless you save first.`
    : `${names.length} files have unsaved changes: ${listed}. They are lost unless you save first.`;
}

/** Unsaved text lives in memory only, so quitting asks first while any file has some, and names them. */
function holdQuitWhileUnsaved() {
  const warning = unsavedWarning(unsavedFiles());
  if (warning === (quitHold?.warning ?? null)) return;
  const before = quitHold;
  quitHold = warning ? { warning, release: holdQuit(warning) } : null;
  before?.release();
}

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  if (patch.editors) holdQuitWhileUnsaved();
  if (patch.editors || patch.active || patch.collapsed) {
    scheduleReviewTabsPersist();
  }
  for (const l of listeners) l();
}

function subscribeEditors(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getEditorsSnapshot(): State {
  return state;
}

export function useEditors(): State {
  return useSyncExternalStore(subscribeEditors, getEditorsSnapshot, getEditorsSnapshot);
}

export function getEditors(): State {
  return state;
}

export function isMarkdown(rel: string): boolean {
  const ext = extOf(rel);
  return ext === "md" || ext === "mdx" || ext === "markdown";
}

export function isExcalidraw(rel: string): boolean {
  return extOf(rel) === "excalidraw";
}

function hasPreviewMode(rel: string): boolean {
  return isMarkdown(rel) || isExcalidraw(rel);
}

let nonce = 0;
/**
 * Open (or focus) a file in the Right Sidebar (`RightPanel`) so files never
 * replace or create tabs in the center Chat pane (unified across Local PC & Cloud VM).
 * A jump target implies the reader wants a line, which only source can show, so it forces source mode.
 */
export function openFile(sessionId: string, root: string, rel: string, at?: { line: number; col?: number }, workspaceRoot = root, source?: string, options?: { readOnly?: boolean }) {
  const id = openPanelFile(sessionId, root, rel, at, workspaceRoot, source, options);
  revealEditor(sessionId, id);
  return id;
}

/** Put a session's file or review on screen: in its right panel, or its editor pane where it has none. It is what ⌘W closes next. */
function revealEditor(sessionId: string, id: string) {
  // A checkout's pane shows its reviews; its files are only in the panel.
  if (!sessionId.startsWith("checkout:")) {
    set({ active: { ...state.active, [sessionId]: id }, collapsed: { ...state.collapsed, [sessionId]: false } });
  }
  setLastFocused("editor");
  showPanelFile(id);
}

/**
 * Open (or focus) a file inside the right side panel's top tab strip without
 * creating a center workspace tab or hijacking the center editor pane.
 */
export function openPanelFile(sessionId: string, root: string, rel: string, at?: { line: number; col?: number }, workspaceRoot = root, source?: string, options?: { readOnly?: boolean }) {
  recordRecentFile(source ?? `local:${root}`, rel);
  const existing = state.editors.find((e) => isPanelEditor(e) && e.sessionId === sessionId && e.root === root && e.rel === rel);
  const kind = fileKind(rel);
  const jump = at && kind === "text" ? { ...at, nonce: ++nonce } : undefined;
  if (existing) {
    set({
      editors: state.editors.map((e) => (e.id === existing.id ? { ...e, workspaceRoot, jump: jump ?? e.jump, viewMode: jump ? "source" : e.viewMode, ...(options?.readOnly !== undefined ? { readOnly: options.readOnly } : {}) } : e)),
    });
    return existing.id;
  }
  const id = JSON.stringify(["panel", sessionId, root, rel]);
  const entry: FileEditorEntry = {
    id,
    sessionId,
    workspaceRoot,
    root,
    ...(source ? { source } : {}),
    ...(options?.readOnly ? { readOnly: true } : {}),
    rel,
    name: fileName(rel),
    dirty: false,
    kind,
    placement: "panel",
    viewMode: jump ? "source" : hasPreviewMode(rel) ? "preview" : "source",
    jump,
  };
  set({ editors: [...state.editors, entry] });
  return id;
}

/**
 * Open (or focus) a file inside a standalone `EditorSplit` pane (such as Cloud Workspace Files)
 * rather than the Right Sidebar's `"panel"` tab strip.
 */
export function openSplitFile(sessionId: string, root: string, rel: string, at?: { line: number; col?: number }, workspaceRoot = root, source?: string) {
  recordRecentFile(source ?? `local:${root}`, rel);
  const existing = state.editors.find((e) => !isPanelEditor(e) && !isReviewEditor(e) && e.sessionId === sessionId && e.root === root && e.rel === rel);
  const kind = fileKind(rel);
  const jump = at && kind === "text" ? { ...at, nonce: ++nonce } : undefined;
  if (existing) {
    set({
      editors: state.editors.map((e) => (e.id === existing.id ? { ...e, workspaceRoot, jump: jump ?? e.jump, viewMode: jump ? "source" : e.viewMode } : e)),
      active: { ...state.active, [sessionId]: existing.id },
      collapsed: { ...state.collapsed, [sessionId]: false },
    });
    return existing.id;
  }
  const id = JSON.stringify([sessionId, root, rel]);
  const entry: FileEditorEntry = {
    id,
    sessionId,
    workspaceRoot,
    root,
    ...(source ? { source } : {}),
    rel,
    name: fileName(rel),
    dirty: false,
    kind,
    viewMode: jump ? "source" : hasPreviewMode(rel) ? "preview" : "source",
    jump,
  };
  set({
    editors: [...state.editors, entry],
    active: { ...state.active, [sessionId]: id },
    collapsed: { ...state.collapsed, [sessionId]: false },
  });
  return id;
}

function hashPreviewSrc(src: string): string {
  // Fast deterministic 64-bit-ish FNV-1a pair so data:image/... URIs never bloat entry.id.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < src.length; i++) {
    const ch = src.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Open (or focus) an inline chat image (data URL, blob URL, external URL, or SVG)
 * directly in the Right Sidebar's media preview tab so images open side-by-side just like code files.
 */
export function openPanelImage(
  sessionId: string,
  image: { src: string; name?: string; root?: string; rel?: string; source?: string },
) {
  const baseRel = image.rel?.trim() || image.name?.trim() || "image.png";
  const root = image.root ?? "";
  const srcHash = hashPreviewSrc(image.src);
  const id = JSON.stringify(["panel-image", sessionId, srcHash]);
  const existing = state.editors.find((e) => e.id === id);
  if (existing) {
    revealEditor(sessionId, existing.id);
    return existing.id;
  }
  const takenRels = new Set(
    state.editors
      .filter((e) => e.sessionId === sessionId && isPanelEditor(e))
      .map((e) => e.rel),
  );
  let rel = baseRel;
  let displayName = fileName(baseRel);
  if (takenRels.has(rel)) {
    let suffix = 2;
    const dot = baseRel.lastIndexOf(".");
    while (takenRels.has(rel)) {
      rel = dot > 0 ? `${baseRel.slice(0, dot)} (${suffix})${baseRel.slice(dot)}` : `${baseRel} (${suffix})`;
      displayName = fileName(rel);
      suffix += 1;
    }
  }
  const entry: FileEditorEntry = {
    id,
    sessionId,
    workspaceRoot: root,
    root,
    ...(image.source ? { source: image.source } : {}),
    rel,
    name: displayName,
    dirty: false,
    kind: "image",
    placement: "panel",
    viewMode: "preview",
    previewSrc: image.src,
  };
  set({ editors: [...state.editors, entry] });
  revealEditor(sessionId, id);
  return id;
}

/**
 * Open (or focus) a file attached to a sent message (PRO-290) in a tab of
 * its session's right panel. Stored at `…/attachments/<session>/<folder>/<name>`:
 * the tab hangs off the session's attachments folder with `<folder>/<name>`
 * as its path, so two files of one name sent in different messages are two
 * tabs. Images, audio and video open in the media surfaces; markdown in
 * Preview. Opening it again focuses the tab it already has.
 */
export function openAttachment(sessionId: string, file: { path: string; name: string }, sentAt?: string, workspaceRoot?: string) {
  const parts = file.path.split(/[\\/]/);
  if (parts.length < 4 || !isAbsolute(file.path) || parts.includes("..")) throw new Error("This attachment's path is not a stored file.");
  const folderName = parts.slice(-2).join("/");
  const root = file.path.slice(0, file.path.length - folderName.length - 1);
  const rel = folderName;
  const entry: AttachmentEditorEntry = {
    id: JSON.stringify([sessionId, "attachment", file.path]),
    sessionId,
    workspaceRoot: workspaceRoot ?? root,
    root,
    rel,
    name: file.name || fileName(rel),
    dirty: false,
    kind: "attachment",
    media: fileKind(rel),
    viewMode: hasPreviewMode(rel) ? "preview" : "source",
    attachment: { path: file.path, ...(sentAt ? { sentAt } : {}) },
  };
  return openReview(entry);
}

/** Open (or focus) a tab of a session: a review, or a file tab that was closed and is put back. */
export function openReview(entry: TabEditorEntry) {
  // Reopening a review focuses its existing buffer without resetting its mode or scroll.
  const existing = state.editors.find((e) => e.id === entry.id);
  if (!existing) set({ editors: [...state.editors, { ...entry, created: entry.created ?? new Date().toISOString() }] });
  else if (entry.kind === "diff" && existing.kind === "diff" && entry.diff.scope === "all") {
    updateDiffRange(entry.id, entry.diff.range, entry.diff.oldPath);
  }
  setActiveEditor(entry.sessionId, entry.id);
  setLastFocused("editor");
  return entry.id;
}

/** A repository diff must never read an absolute path outside its checkout. */
export function reviewPath(root: string, path: string): string | null {
  const prefix = `${root.replace(/\/$/, "")}/`;
  const rel = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\0") || rel.split(/[\\/]/).includes("..")) return null;
  return rel.replace(/^\.\//, "");
}

export function openDiff(sessionId: string, root: string, rel: string, diff: Omit<DiffEditorEntry["diff"], "mode">) {
  const path = reviewPath(root, rel);
  if (!path || (diff.oldPath && !reviewPath(root, diff.oldPath))) throw new Error("This file is outside the repository.");
  rel = path;
  const id = JSON.stringify([sessionId, root, "diff", rel, diff.scope, diff.scope === "turn" ? diff.range : [diff.target, diff.uncommitted]]);
  if (!diff.range) throw new Error("No snapshots are available for this turn.");
  return openReview({ id, sessionId, root, workspaceRoot: root, rel, name: `${fileName(rel)} · ${diff.scope === "turn" ? diff.turnLabel ?? "Latest turn" : diff.uncommitted ? "Uncommitted changes" : "All changes"}`,
    kind: "diff", dirty: false, viewMode: "source", diff: { ...diff, mode: "diff" } });
}

/** The scope's name in a review tab's title. */
export function reviewScopeLabel(diff: Pick<DiffEditorEntry["diff"], "scope" | "turnLabel" | "uncommitted">): string {
  return diff.scope === "turn" ? diff.turnLabel ?? "Latest turn" : diff.uncommitted ? "Uncommitted changes" : "All changes";
}

/**
 * Open (or focus) the one review tab of a scope, which stacks every changed file (PRO-392), on `rel`.
 * A live comparison's tab follows the newest range; a fixed snapshot is a tab of its own.
 */
export function openReviewStack(sessionId: string, root: string, rel: string, diff: Omit<DiffEditorEntry["diff"], "mode" | "stack" | "focus" | "oldPath">) {
  const path = reviewPath(root, rel);
  if (!path) throw new Error("This file is outside the repository.");
  if (!diff.range) throw new Error("No snapshots are available for this turn.");
  const id = JSON.stringify([sessionId, root, "review", diff.scope, diff.scope === "turn" ? diff.range : [diff.target, diff.uncommitted]]);
  const existing = state.editors.find((e) => e.id === id);
  if (existing?.kind === "diff") {
    set({ editors: state.editors.map((e) => e.id === id && e.kind === "diff" ? { ...e, rel: path, diff: { ...e.diff, range: diff.range, focus: (e.diff.focus ?? 0) + 1 } } : e) });
    setActiveEditor(sessionId, id);
    setLastFocused("editor");
    return id;
  }
  return openReview({ id, sessionId, root, workspaceRoot: root, rel: path, name: `Review · ${reviewScopeLabel(diff)}`,
    kind: "diff", dirty: false, viewMode: "source", diff: { ...diff, mode: "diff", stack: true, focus: 0 } });
}

export function openPr(sessionId: string, root: string, pr: PrAssociation) {
  const id = JSON.stringify([sessionId, root, "pr", pr.url.toLowerCase().replace(/\/$/, "")]);
  return openReview({ id, sessionId, root, workspaceRoot: root, rel: pr.url, name: `PR #${pr.number}`, kind: "pr", dirty: false, viewMode: "source", pr });
}

/**
 * Open (or focus) a check's log in a tab of the right panel (PRO-394). One tab per check:
 * opening it again for a newer state of the check points the tab at that.
 */
export function openCheckLog(sessionId: string, root: string, pr: { url: string; number: number }, check: Omit<CheckLogEditorEntry["check"], "prUrl" | "prNumber">, failures: number, options?: { cloud?: boolean }) {
  const id = JSON.stringify([sessionId, root, "checkLog", pr.url.toLowerCase().replace(/\/$/, ""), check.url]);
  const entry: CheckLogEditorEntry = { id, sessionId, root, workspaceRoot: root, rel: check.url, name: `${check.name} · log`, kind: "checkLog", dirty: false, viewMode: "source",
    check: { ...check, prUrl: pr.url, prNumber: pr.number }, failures, ...(options?.cloud ? { cloud: true } : {}) };
  if (state.editors.some((e) => e.id === id)) set({ editors: state.editors.map((e) => e.id === id ? { ...entry, created: e.created } : e) });
  return openReview(entry);
}

/**
 * Open (or focus) a local session artifact full-size in a tab of the right panel (PRO-245).
 */
export function openArtifactTab(
  sessionId: string,
  root: string,
  artifact: { slug: string; title: string; version?: number | null },
) {
  const id = JSON.stringify([sessionId, "artifact", artifact.slug]);
  const entry: ArtifactEditorEntry = {
    id,
    sessionId,
    root,
    workspaceRoot: root,
    rel: artifact.slug,
    name: artifact.title || artifact.slug,
    kind: "artifact",
    dirty: false,
    viewMode: "preview",
    artifact: { sessionId, slug: artifact.slug, title: artifact.title || artifact.slug, version: artifact.version ?? null },
  };
  if (state.editors.some((e) => e.id === id)) {
    set({ editors: state.editors.map((e) => (e.id === id ? { ...entry, created: e.created } : e)) });
  }
  return openReview(entry);
}

/** A conflict tab's title: the file's name and what is left to resolve in it. */
export function conflictTabName(rel: string, conflicts: number): string {
  return `${fileName(rel)} · ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`;
}

/**
 * Open (or focus) a conflicted file of the merge in progress in a tab of the right panel.
 * One tab per file: reopening it for a newer merge points it at that merge.
 */
export function openConflict(sessionId: string, root: string, rel: string, merge: { head: string; mergeHead: string }, conflicts: number) {
  const path = reviewPath(root, rel);
  if (!path) throw new Error("This file is outside the repository.");
  const id = JSON.stringify([sessionId, root, "conflict", path]);
  const conflict = { head: merge.head, mergeHead: merge.mergeHead, conflicts };
  const existing = state.editors.find((e) => e.id === id);
  if (existing?.kind === "conflict" && (existing.conflict.head !== merge.head || existing.conflict.mergeHead !== merge.mergeHead)) {
    set({ editors: state.editors.map((e) => e.id === id && e.kind === "conflict" ? { ...e, name: conflictTabName(path, conflicts), conflict } : e) });
  }
  return openReview({ id, sessionId, root, workspaceRoot: root, rel: path, name: conflictTabName(path, conflicts), kind: "conflict", dirty: false, viewMode: "source", conflict });
}

/** The conflict tab read its file again: its title follows what is left. */
export function setConflictCount(id: string, conflicts: number) {
  const entry = state.editors.find((e) => e.id === id);
  if (entry?.kind !== "conflict" || entry.conflict.conflicts === conflicts) return;
  set({ editors: state.editors.map((e) => e.id === id && e.kind === "conflict" ? { ...e, name: conflictTabName(e.rel, conflicts), conflict: { ...e.conflict, conflicts } } : e) });
}

export async function setDiffMode(id: string, mode: DiffMode) {
  const entry = state.editors.find((e) => e.id === id);
  if (entry?.kind !== "diff" || entry.diff.mode === mode) return;
  if (entry.diff.mode === "edit" && entry.dirty) {
    const leave = await confirmInApp({
      title: "Leave Edit with unsaved changes?",
      body: `${fileName(entry.rel)} has unsaved changes. They stay in this tab until you save or close it.`,
      action: "Leave Edit",
      cancel: "Keep editing",
    });
    if (!leave) return;
  }
  set({ editors: state.editors.map((e) => e.id === id && e.kind === "diff" ? { ...e, diff: { ...e.diff, mode } } : e) });
}

export function updateDiffRange(id: string, range: ChangeRange | null, oldPath?: string) {
  set({ editors: state.editors.map((e) => e.id === id && e.kind === "diff" ? { ...e, diff: { ...e.diff, range, oldPath } } : e) });
}

/** Link routing in a Markdown preview uses the document parent for files but the captured session workspace for browser tabs. */
export function editorLinkContext(entry: EditorEntry) {
  const abs = `${entry.root}/${entry.rel}`;
  const separator = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
  return {
    sessionId: entry.sessionId,
    cwd: entry.workspaceRoot,
    basePath: separator > 0 ? abs.slice(0, separator) : entry.root,
  };
}

async function confirmDiscard(names: string[]): Promise<boolean> {
  if (!names.length) return true;
  const one = names.length === 1;
  return confirmInApp({
    title: one ? `Close ${names[0]} without saving?` : `Close ${names.length} files without saving?`,
    body: `${one ? "Its unsaved changes are" : "Their unsaved changes are"} lost. This can't be undone.`,
    action: "Discard",
    cancel: "Keep editing",
    destructive: true,
  });
}

export async function closeEditor(id: string) {
  const e = state.editors.find((x) => x.id === id);
  if (!e) return true;
  if (e.dirty && !(await confirmDiscard([e.name]))) return false;
  discardStashedBuffers([id]);
  const rest = state.editors.filter((x) => x.id !== id);
  if (isPanelEditor(e)) {
    set({ editors: rest });
    return true;
  }
  const siblings = rest.filter((x) => x.sessionId === e.sessionId && !isPanelEditor(x) && (e.sessionId.startsWith("checkout:") || !isReviewEditor(x)));
  const wasActive = state.active[e.sessionId] === id;
  // The neighbour to the left takes over, like a browser closing a tab.
  const idx = state.editors.filter((x) => x.sessionId === e.sessionId && !isPanelEditor(x) && (e.sessionId.startsWith("checkout:") || !isReviewEditor(x))).findIndex((x) => x.id === id);
  const next = siblings[Math.max(0, Math.min(idx, siblings.length - 1))]?.id ?? null;
  set({
    editors: rest,
    active: wasActive ? { ...state.active, [e.sessionId]: next } : state.active,
  });
  clearSelectedReview(e.sessionId, id);
  return true;
}

/** Close every editor of a session (or only file editors when `filesOnly` is true), asking once if any is unsaved. */
export async function closeAllEditors(sessionId: string, filesOnly = false) {
  const mine = state.editors.filter((x) => x.sessionId === sessionId && (!filesOnly || !isReviewEditor(x)));
  if (!mine.length) return;
  if (!(await confirmDiscard(mine.filter((x) => x.dirty).map((x) => x.name)))) return;
  discardStashedBuffers(mine.map((x) => x.id));
  for (const e of mine) clearSelectedReview(e.sessionId, e.id);
  set({
    editors: state.editors.filter((x) => !mine.some((e) => e.id === x.id)),
    active: { ...state.active, [sessionId]: null },
  });
}

/** Drop editors without asking, e.g. a signed-out identity's cloud files. */
export function dropEditors(match: (entry: EditorEntry) => boolean) {
  const gone = state.editors.filter(match);
  if (!gone.length) return;
  discardStashedBuffers(gone.map((e) => e.id));
  for (const e of gone) clearSelectedReview(e.sessionId, e.id);
  const active = { ...state.active };
  for (const e of gone) if (active[e.sessionId] === e.id) active[e.sessionId] = null;
  set({ editors: state.editors.filter((e) => !match(e)), active });
}

export function setActiveEditor(sessionId: string, id: string | null) {
  const entry = state.editors.find((e) => e.id === id && e.sessionId === sessionId);
  if (entry && isPanelEditor(entry)) return;
  if (entry && isTabEditor(entry)) {
    selectSessionTab(sessionId, { kind: "review", id: entry.id });
    if (isPanelTabEntry(entry)) return revealEditor(sessionId, entry.id);
  }
  set({ active: { ...state.active, [sessionId]: id }, collapsed: { ...state.collapsed, [sessionId]: false } });
}

/** Called only after the backend's complete local session list has arrived; never prunes cloud or machine session editors. */
export function pruneReviewTabs(sessions: readonly { id: string; worktreeRemoved?: boolean }[]) {
  const kept = new Set(sessions.filter((s) => !s.worktreeRemoved).map((s) => s.id));
  dropEditors((e) => (isTabEditor(e) || isPanelEditor(e)) && isLocalKey(e.sessionId) && !e.sessionId.startsWith("checkout:") && !kept.has(e.sessionId));
}

export function setEditorDirty(id: string, dirty: boolean) {
  const e = state.editors.find((x) => x.id === id);
  if (!e || (e.kind !== "text" && e.kind !== "diff") || e.dirty === dirty || (e.kind === "text" && e.attachment && dirty)) return;
  set({ editors: state.editors.map((x) => (x.id === id ? { ...x, dirty } : x)) });
}

export function setViewMode(id: string, viewMode: ViewMode) {
  set({ editors: state.editors.map((x) => (x.id === id && (x.kind === "text" || (x.kind === "attachment" && x.media === "text")) ? { ...x, viewMode } : x)) });
}

/** Flip preview and source for a markdown or excalidraw editor; other files stay as source. */
export function toggleViewMode(id: string) {
  const e = state.editors.find((x) => x.id === id);
  if (!e || (e.kind !== "text" && !(e.kind === "attachment" && e.media === "text")) || !hasPreviewMode(e.rel)) return;
  setViewMode(id, e.viewMode === "preview" ? "source" : "preview");
}

export function setPaneCollapsed(sessionId: string, collapsed: boolean) {
  set({ collapsed: { ...state.collapsed, [sessionId]: collapsed } });
}

export function setLastFocused(region: Region) {
  if (state.lastFocused !== region) set({ lastFocused: region });
}

export function clearJump(id: string) {
  set({ editors: state.editors.map((x) => (x.id === id ? { ...x, jump: undefined } : x)) });
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
