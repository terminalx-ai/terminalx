import { revealInFileManager } from "@/lib/platform";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Compartment, EditorState, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import {
  EditorView,
  GutterMarker,
  drawSelection,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightWhitespace,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, Download } from "@/icons";
import { Markdown } from "@/components/chat/Markdown";
import { documentSelection, EDITOR_SELECTION, FileToChatContext, SelectionToChat, type SelectionSpot } from "@/components/chat/SelectionToChat";
import { ExcalidrawPreview } from "@/components/preview/ExcalidrawPreview";
import { Button } from "@/components/ui/button";
import { api, fs } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { filePlace, quoteSelection } from "@/lib/selectionQuote";
import { getPrefs, usePrefs } from "@/lib/prefs";
import { registerLiveEditor } from "@/lib/editorViews";
import { localProjectImages } from "@/lib/projectImages";
import { languageFor, loadLanguageFor, raccoonTheme } from "@/lib/codemirror";
import { codeMirrorThemeExtension } from "@/lib/codeThemesEditor";
import { useTheme } from "@/lib/theme";
import { syncTufteSidenotes } from "@/lib/tufteSidenotes";
import { diffLines } from "@/lib/diff";
import { clearJump, editorLinkContext, getEditors, isExcalidraw, isMarkdown, setEditorDirty, setViewMode, type FileEditorEntry } from "@/lib/editors";
import { changedSince, fileErrorText, isConflict, stashBuffer, takeStashedBuffer, useFileSource, type FileState } from "@/lib/workspaceFiles";
import { useShortcut, useShortcutKeys } from "@/lib/hotkeys";
import { cn } from "@/lib/cn";
import { EditorToolbar } from "./EditorToolbar";
import { useFileChange } from "./FileCrumb";
import { AttachmentToolbar } from "./AttachmentToolbar";
import { FindBar, findPanel, type FindPanelHandle } from "./FindPanel";

// ---- git gutter: which lines differ from HEAD

type Mark = "added" | "modified" | "deleted";
const setMarks = StateEffect.define<Map<number, Mark>>();
const marksField = StateField.define<Map<number, Mark>>({
  create: () => new Map(),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    return value;
  },
});

class GitMarker extends GutterMarker {
  constructor(private kind: Mark) {
    super();
  }
  eq(other: GitMarker) {
    return other.kind === this.kind;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-git-mark cm-git-${this.kind}`;
    return el;
  }
}
const markers: Record<Mark, GitMarker> = { added: new GitMarker("added"), modified: new GitMarker("modified"), deleted: new GitMarker("deleted") };

const gitGutter = [
  marksField,
  gutter({
    class: "cm-git-gutter",
    lineMarker(view, line) {
      const n = view.state.doc.lineAt(line.from).number;
      const kind = view.state.field(marksField).get(n);
      return kind ? markers[kind] : null;
    },
    lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setMarks))),
  }),
];

/**
 * Per-line status against the committed text. Each run of changed lines is
 * read as a whole: adds beside deletes are a modification, adds alone are
 * new lines, deletes alone leave a marker where the lines used to be.
 */
function gitMarks(head: string, now: string): Map<number, Mark> {
  const out = new Map<number, Mark>();
  let lastNew = 0;
  let adds: number[] = [];
  let dels = 0;
  const close = () => {
    if (adds.length) for (const n of adds) out.set(n, dels ? "modified" : "added");
    else if (dels) out.set(lastNew + 1, "deleted");
    adds = [];
    dels = 0;
  };
  for (const l of diffLines(head, now, 3000)) {
    if (l.kind === "add" && l.newNo) adds.push(l.newNo);
    else if (l.kind === "del") dels++;
    else if (l.newNo) {
      close();
      lastNew = l.newNo;
    }
  }
  close();
  return out;
}

/** The source view's View options (PRO-297), swapped in place as they change. */
const wrapExtension = (on: boolean): Extension => (on ? EditorView.lineWrapping : []);
const whitespaceExtension = (on: boolean): Extension => (on ? highlightWhitespace() : []);

/**
 * Compare a CodeMirror `Text` rope against a saved string without flattening
 * the rope with `doc.toString()` on every keystroke: length mismatch exits in
 * O(1), and equal-length docs stream existing rope chunks via `doc.iter()`.
 */
export function docEqualsString(doc: Text, target: string): boolean {
  if (doc.length !== target.length) return false;
  let offset = 0;
  const iter = doc.iter();
  while (!iter.next().done) {
    const chunk = iter.value;
    if (chunk.length > 0) {
      if (!target.startsWith(chunk, offset)) return false;
      offset += chunk.length;
    }
  }
  return offset === target.length;
}

/** The file name a download suggests: the file's own. */
const downloadName = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1) || "file";

/**
 * A file open for editing. ⌘S saves; the tab shows a dot while the buffer
 * differs from disk. A local file's mtime is compared with the one last read
 * every two seconds; a cloud workspace's file (PRO-24) is re-checked when
 * the runtime reports it changed, and after every reconnect. A clean buffer
 * follows the file silently, a dirty one shows a banner and lets the reader
 * choose. A cloud save is conditional on the content the buffer was based
 * on, so an edit made meanwhile (by an agent, or another device) is never
 * overwritten without an explicit choice, and an unsaved cloud buffer
 * survives reconnects and the workspace page closing.
 */
export function EditorPane({ entry, visible, embedded = false }: { entry: FileEditorEntry; visible: boolean; embedded?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const savedDoc = useRef<string>("");
  const fileState = useRef<FileState>({ version: "" });
  const headDoc = useRef<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "binary" | "error" | "offline">("loading");
  const [error, setError] = useState<string | null>(null);
  const [tooLarge, setTooLarge] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  // A cloud save was refused: the file changed since the buffer was read.
  const [conflict, setConflict] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [truncated, setTruncated] = useState(false);
  // The ⌘F bar while it is open; its element belongs to CodeMirror, its contents to React.
  const [find, setFind] = useState<FindPanelHandle | null>(null);
  // The buffer as text, for the markdown preview; refreshed a beat after edits.
  const [docText, setDocText] = useState("");
  // Copy and Download say how they went, a moment, under the toolbar.
  const [notice, setNotice] = useState<string | null>(null);
  // Counts each read and save of the file, so its status badge is asked for again.
  const [revision, setRevision] = useState(0);
  const wrapSlot = useRef(new Compartment()).current;
  const whitespaceSlot = useRef(new Compartment()).current;
  const codeThemeSlot = useRef(new Compartment()).current;
  const tabSlot = useRef(new Compartment()).current;
  const tabMovesFocusRef = useRef(false);
  const escapeTabRef = useRef(false);
  const { editorWrap, editorShowWhitespace, codeTheme, markdownStyle } = usePrefs();
  const { resolvedMode } = useTheme();
  const previewContainerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const source = useFileSource(entry.source, entry.root);
  const cloud = source?.kind === "cloud";
  // A sent message's file (PRO-290) is the copy that was sent: never edited.
  const attachment = entry.attachment;
  const readOnly = !!source?.readOnly || !!attachment || !!entry.readOnly;
  const abs = `${entry.root}/${entry.rel}`;
  const markdown = isMarkdown(entry.rel);
  const excalidraw = isExcalidraw(entry.rel);
  const previewable = markdown || excalidraw;
  const preview = previewable && entry.viewMode === "preview";
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const linkContext = useMemo(() => editorLinkContext(entry), [entry]);
  // Only for a file of a checkout on this computer: an attachment or a file from outside has no project around it.
  const inCheckout = !entry.source && !attachment && !entry.readOnly;
  const projectImages = useMemo(() => (inCheckout ? localProjectImages(entry.root, entry.rel) : undefined), [inCheckout, entry.root, entry.rel]);
  // A local checkout's file says how it differs from HEAD; a cloud file, sent attachment, and outside read-only file have no badge.
  const change = useFileChange(!entry.source && !attachment && !entry.readOnly ? entry.root : undefined, entry.rel, visible, revision);
  const describeError = useCallback((e: unknown) => (cloud ? fileErrorText(e) : String(e)), [cloud]);

  const updateMarks = useCallback(() => {
    const view = viewRef.current;
    if (!view || headDoc.current == null) return;
    view.dispatch({ effects: setMarks.of(gitMarks(headDoc.current, view.state.doc.toString())) });
  }, []);

  const markSaved = useCallback(
    (text: string, state: FileState) => {
      fileState.current = state;
      savedDoc.current = text;
      dirtyRef.current = false;
      setRevision((n) => n + 1);
      setDirty(false);
      setEditorDirty(entry.id, false);
      setChangedOnDisk(false);
      setConflict(false);
      setError(null);
    },
    [entry.id],
  );

  /** `base`: the content hash the save is conditional on (null: the file must not exist). */
  const write = useCallback(
    async (base: string | null | undefined) => {
      const view = viewRef.current;
      if (!view || !source || readOnly) return;
      const text = view.state.doc.toString();
      try {
        markSaved(text, await source.writeText(entry.rel, text, base));
      } catch (e) {
        if (isConflict(e)) setConflict(true);
        else setError(describeError(e));
      }
    },
    [source, entry.rel, readOnly, markSaved, describeError],
  );

  const save = useCallback(() => write(fileState.current.etag), [write]);

  // Save and Find are the reader's shortcuts, not CodeMirror's fixed keys. They act on the editor that has the focus.
  const saveKeys = useShortcutKeys("files.save");
  const copyKeys = useShortcutKeys("files.copyContents");
  const focused = () => {
    const view = viewRef.current;
    return view && view.dom.contains(document.activeElement) ? view : null;
  };
  const saveFocused = useCallback(() => (focused() ? (void save(), true) : false), [save]);
  const findFocused = useCallback(() => {
    const view = focused();
    return view ? (openSearchPanel(view), true) : false;
  }, []);
  useShortcut("files.save", saveFocused, { enabled: visible });
  useShortcut("files.find", findFocused, { enabled: visible });

  const flash = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((now) => (now === text ? null : now)), 2500);
  }, []);

  /**
   * The whole file as the reader has it: the buffer, unsaved edits and all,
   * unless the editor shows only the start of a large file. Then the file
   * itself, read again in full.
   */
  const wholeText = useCallback(async () => {
    const view = viewRef.current;
    if (truncated && source?.kind === "local") return fs.readWholeText(abs);
    return view ? view.state.doc.toString() : docText;
  }, [truncated, source, abs, docText]);

  const copyContents = useCallback(async () => {
    try {
      await copyText(await wholeText());
      setError(null);
      flash("Copied the file's contents");
    } catch (e) {
      setError(`Could not copy the file: ${describeError(e)}`);
    }
  }, [wholeText, flash, describeError]);

  /**
   * Save a copy where the reader picks. A local file with nothing unsaved
   * is copied byte for byte (whatever its size or encoding); an unsaved
   * buffer, or a cloud workspace's file, is written as the text it holds.
   */
  const download = useCallback(async () => {
    const view = viewRef.current;
    if (!source) return;
    if (!view && !(tooLarge && source.kind === "cloud" && source.readBytes)) return;
    const to = await saveDialog({ title: `Download ${downloadName(entry.rel)}`, defaultPath: downloadName(entry.rel) }).catch(() => null);
    if (!to) return;
    try {
      if (!view && source.readBytes) {
        const { bytes } = await source.readBytes(entry.rel);
        await fs.exportFile(to, { content: new TextDecoder().decode(bytes) });
      } else if (view) {
        const unsaved = !docEqualsString(view.state.doc, savedDoc.current);
        await fs.exportFile(to, source.kind === "local" && !entry.readOnly && (!unsaved || truncated) ? { from: abs } : { content: view.state.doc.toString() });
      }
      setError(null);
      flash(`Saved a copy to ${to}`);
    } catch (e) {
      setError(`Could not download the file: ${describeError(e)}`);
    }
  }, [source, entry.rel, entry.readOnly, abs, truncated, tooLarge, flash, describeError]);

  // ⌥⌘C acts on the file tab that has the focus, in Preview as in Source.
  const copyFocused = useCallback(() => (status === "ready" && paneRef.current?.contains(document.activeElement) ? (void copyContents(), true) : false), [status, copyContents]);
  useShortcut("files.copyContents", copyFocused, { enabled: visible });

  // Selected text goes into the chat beside this file, with its place in the file.
  const toChat = useContext(FileToChatContext);
  const place = attachment?.path ?? (entry.readOnly || (!entry.source && toChat && entry.root !== toChat.cwd) ? abs : entry.rel);
  const readSelection = useCallback((): SelectionSpot | null => {
    // A preview is drawn from the file: it has no lines of its own.
    if (preview) return documentSelection(previewContainerRef.current, "[data-markdown-style]", (text) => quoteSelection(text, place));
    const view = viewRef.current;
    if (!view) return null;
    const { from, to } = view.state.selection.main;
    if (from === to || to < view.viewport.from || from > view.viewport.to) return null;
    const { doc } = view.state;
    if (to - from < 1_000 && !doc.sliceString(from, to).trim()) return null;
    const box = view.scrollDOM.getBoundingClientRect();
    return {
      start: view.coordsAtPos(from) ?? box,
      end: view.coordsAtPos(to) ?? box,
      quote: () => {
        const first = doc.lineAt(from);
        const last = doc.lineAt(to);
        // A selection that ends before the first character of a line does not hold that line.
        const line = last.number > first.number && last.from === to ? last.number - 1 : last.number;
        return quoteSelection(doc.sliceString(from, to), filePlace(place, first.number, line));
      },
    };
  }, [preview, place]);
  const addToChat = useCallback((text: string) => {
    const view = viewRef.current;
    if (view && !preview) view.dispatch({ selection: { anchor: view.state.selection.main.to } });
    toChat?.add(text);
  }, [preview, toChat]);

  // Wrap and whitespace change the open view at once.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: [wrapSlot.reconfigure(wrapExtension(editorWrap)), whitespaceSlot.reconfigure(whitespaceExtension(editorShowWhitespace))] });
  }, [editorWrap, editorShowWhitespace, wrapSlot, whitespaceSlot, status]);

  /**
   * Resolve a conflict in favour of the buffer: overwrite what is there now,
   * knowingly — still conditional on that version, so a change after this
   * choice is another conflict, never lost.
   */
  const overwrite = useCallback(async () => {
    if (!source) return;
    try {
      const now = await source.stat(entry.rel, { etag: true });
      if (now && source.kind === "cloud" && !now.etag) {
        setError("The file in the workspace is too large to compare; it was not overwritten.");
        return;
      }
      // Gone meanwhile: recreate it, refusing if it reappears first (a
      // cloud save conditional on "must not exist").
      await write(now ? now.etag : null);
    } catch (e) {
      setError(describeError(e));
    }
  }, [source, entry.rel, write, describeError]);

  const reloadFromDisk = useCallback(async (force = false) => {
    const view = viewRef.current;
    if (!view || !source) return;
    if (!force && (dirtyRef.current || !docEqualsString(view.state.doc, savedDoc.current))) {
      setChangedOnDisk(true);
      return;
    }
    try {
      const f = await source.readText(entry.rel);
      const currentView = viewRef.current;
      if (!currentView) return;
      if (!force && (dirtyRef.current || !docEqualsString(currentView.state.doc, savedDoc.current))) {
        setChangedOnDisk(true);
        return;
      }
      currentView.dispatch({ changes: { from: 0, to: currentView.state.doc.length, insert: f.content } });
      if (previewRef.current) setDocText(f.content);
      markSaved(f.content, { version: f.version, etag: f.etag });
      updateMarks();
    } catch (e) {
      setError(describeError(e));
    }
  }, [source, entry.rel, markSaved, updateMarks, describeError]);

  // Mount: read the file (or restore an unsaved cloud buffer), build the
  // editor, fetch HEAD for the gutter.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    if (!source) {
      setStatus("offline");
      return;
    }
    let cancelled = false;
    let markTimer: number | undefined;
    let textTimer: number | undefined;
    let unregister: (() => void) | undefined;
    setTooLarge(false);
    (async () => {
      try {
        const stash = source.kind === "cloud" || embedded || entry.placement === "panel" ? takeStashedBuffer(entry.id) : undefined;
        let doc: string;
        if (stash) {
          doc = stash.text;
          savedDoc.current = stash.saved;
          fileState.current = stash.state;
        } else {
          const f = await source.readText(entry.rel);
          if (cancelled) return;
          if (f.binary) {
            setStatus("binary");
            return;
          }
          doc = f.content;
          savedDoc.current = f.content;
          fileState.current = { version: f.version, etag: f.etag };
          setTruncated(f.truncated);
        }
        if (previewRef.current) setDocText(doc);
        const restoredDirty = doc !== savedDoc.current;
        dirtyRef.current = restoredDirty;
        setDirty(restoredDirty);
        setEditorDirty(entry.id, restoredDirty);
        const langSlot = new Compartment();
        const initialLang = languageFor(entry.rel);
        const extensions: Extension[] = [
          raccoonTheme,
          codeThemeSlot.of(codeMirrorThemeExtension(getPrefs().codeTheme, resolvedMode)),
          lineNumbers(),
          gitGutter,
          highlightActiveLine(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightSelectionMatches(),
          findPanel(setFind),
          langSlot.of(initialLang),
          wrapSlot.of(wrapExtension(getPrefs().editorWrap)),
          whitespaceSlot.of(whitespaceExtension(getPrefs().editorShowWhitespace)),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of({
            "aria-description": "Press Escape then Tab, or Control+M, to move focus out of the editor.",
          }),
          EditorView.domEventHandlers({
            keydown(event) {
              if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
                escapeTabRef.current = true;
              } else if (event.key !== "Tab") {
                escapeTabRef.current = false;
              }
              return false;
            },
            blur() {
              escapeTabRef.current = false;
              return false;
            },
          }),
          tabSlot.of(
            keymap.of([
              {
                key: "Ctrl-m",
                run: () => {
                  const next = !tabMovesFocusRef.current;
                  tabMovesFocusRef.current = next;
                  escapeTabRef.current = false;
                  flash(next ? "Tab moves focus (Ctrl+M to indent)" : "Tab indents (Ctrl+M to move focus)");
                  return true;
                },
              },
              {
                key: "Tab",
                run: (target) => {
                  if (tabMovesFocusRef.current || escapeTabRef.current) {
                    escapeTabRef.current = false;
                    return false;
                  }
                  return indentWithTab.run ? indentWithTab.run(target) : false;
                },
                shift: (target) => {
                  if (tabMovesFocusRef.current || escapeTabRef.current) {
                    escapeTabRef.current = false;
                    return false;
                  }
                  return indentWithTab.shift ? indentWithTab.shift(target) : false;
                },
              },
            ]),
          ),
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            // Find is the app's shortcut (below), so the reader can move it.
            ...searchKeymap.filter((binding) => binding.key !== "Mod-f"),
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            // A caret that moves tells nobody; a selection that is made, changed or gone does.
            if (u.selectionSet && !(u.startState.selection.main.empty && u.state.selection.main.empty)) document.dispatchEvent(new Event(EDITOR_SELECTION));
            if (!u.docChanged) return;
            const d = !docEqualsString(u.state.doc, savedDoc.current);
            if (d !== dirtyRef.current) {
              dirtyRef.current = d;
              setDirty(d);
              setEditorDirty(entry.id, d);
            }
            window.clearTimeout(markTimer);
            markTimer = window.setTimeout(updateMarks, 250);
            if (previewRef.current) {
              window.clearTimeout(textTimer);
              textTimer = window.setTimeout(() => {
                if (previewRef.current) setDocText(u.state.doc.toString());
              }, 150);
            }
          }),
        ];
        const view = new EditorView({ parent: el, state: EditorState.create({ doc, extensions }) });
        view.scrollDOM.classList.add("scrollbar-thin");
        viewRef.current = view;
        if (Array.isArray(initialLang) && initialLang.length === 0) {
          void loadLanguageFor(entry.rel).then((ext) => {
            if (!cancelled && (!Array.isArray(ext) || ext.length > 0)) {
              view.dispatch({ effects: langSlot.reconfigure(ext) });
            }
          }).catch(() => { /* loadLanguageFor logs the failure; the file stays plain text. */ });
        }
        unregister = registerLiveEditor(abs, { view, isDirty: () => !docEqualsString(view.state.doc, savedDoc.current), save });
        setStatus("ready");
        if (stash) {
          // Restored after being away: the file may have moved on meanwhile.
          const now = await source.stat(entry.rel).catch(() => fileState.current);
          if (!cancelled && changedSince(fileState.current, now)) setChangedOnDisk(true);
        }
        if (source.kind !== "local" || attachment || entry.readOnly) return;
        try {
          const tree = await api.headTree(entry.root);
          if (cancelled || !tree) return;
          const pair = await api.fileContentsAt(entry.root, entry.rel, tree, null);
          if (cancelled) return;
          headDoc.current = pair.before ?? "";
          updateMarks();
        } catch {
          headDoc.current = null;
        }
      } catch (e) {
        if (!cancelled) {
          const code = typeof e === "object" && e && "code" in e ? String((e as { code: unknown }).code) : null;
          setTooLarge(code === "too_large");
          setStatus("error");
          setError(describeError(e));
        }
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(markTimer);
      window.clearTimeout(textTimer);
      unregister?.();
      const view = viewRef.current;
      // A review or right-panel file can unmount when switching sessions or toggling the panel.
      // Like cloud buffers, its unsaved text must outlive that unmounted view.
      if (view && (source.kind === "cloud" || embedded || entry.placement === "panel") && !docEqualsString(view.state.doc, savedDoc.current) && getEditors().editors.some((e) => e.id === entry.id)) {
        stashBuffer(entry.id, { text: view.state.doc.toString(), saved: savedDoc.current, state: fileState.current });
      }
      view?.destroy();
      viewRef.current = null;
      setFind(null);
    };
  }, [abs, entry.id, entry.rel, entry.root, entry.placement, entry.readOnly, readOnly, source, save, updateMarks, describeError, embedded, attachment, wrapSlot, whitespaceSlot, codeThemeSlot, tabSlot, flash]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: codeThemeSlot.reconfigure(codeMirrorThemeExtension(codeTheme, resolvedMode)) });
  }, [codeTheme, resolvedMode, codeThemeSlot]);

  useEffect(() => {
    if (!preview || !markdown || status !== "ready") return;
    syncTufteSidenotes(previewContainerRef.current, markdownStyle === "tufte");
  }, [preview, markdown, status, docText, markdownStyle]);

  // Jump to a line when asked (from search results or the tree).
  useEffect(() => {
    const view = viewRef.current;
    const j = entry.jump;
    if (!view || !j || status !== "ready") return;
    const line = Math.max(1, Math.min(view.state.doc.lines, j.line));
    const info = view.state.doc.line(line);
    const pos = Math.min(info.to, info.from + (j.col ?? 0));
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    view.focus();
    clearJump(entry.id);
  }, [entry.jump, entry.id, status]);

  // Sync Markdown preview text only when Preview mode becomes active.
  useEffect(() => {
    if (preview && status === "ready" && viewRef.current) {
      setDocText(viewRef.current.state.doc.toString());
    }
  }, [preview, status]);

  // Focus when shown.
  useEffect(() => {
    if (visible && status === "ready" && !preview) requestAnimationFrame(() => viewRef.current?.focus());
  }, [visible, status, preview]);

  // Follow the file: a clean buffer reloads, a dirty one asks.
  const checkForChange = useCallback(async () => {
    if (!source) return;
    const now = await source.stat(entry.rel).catch(() => undefined);
    if (now === undefined) return;
    if (now === null) {
      // Gone (deleted, or mid-rename by another tool). A local file keeps
      // its buffer quietly until it is back; a cloud one says so.
      if (source.kind === "cloud") setChangedOnDisk(true);
      return;
    }
    if (!changedSince(fileState.current, now)) return;
    if (!dirtyRef.current) void reloadFromDisk();
    else setChangedOnDisk(true);
  }, [source, entry.rel, reloadFromDisk]);

  // A local file is polled while visible and foregrounded; a cloud one is re-checked when the
  // runtime says it changed, or after a reconnect (`null`: changes missed).
  useEffect(() => {
    if (status !== "ready" || !source) return;
    if (source.watch) {
      const stop = source.watch((paths) => {
        if (paths === null || paths.includes(entry.rel)) void checkForChange();
      });
      // The file was read before this subscription existed. A change that
      // landed in between was announced to no one, so look once now.
      void checkForChange();
      return stop;
    }
    if (!visible) return;
    if (document.visibilityState === "visible") void checkForChange();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void checkForChange();
    };
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void checkForChange();
    }, 2000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [visible, status, source, entry.rel, checkForChange]);

  return (
    <div ref={paneRef} className="relative flex h-full min-h-0 flex-col bg-background">
      {attachment ? (
        <AttachmentToolbar
          path={attachment.path}
          name={entry.name}
          sentAt={attachment.sentAt}
          markdown={previewable && !embedded}
          viewMode={entry.viewMode}
          onViewModeChange={(mode) => setViewMode(entry.id, mode)}
          copyContents={() => {
            // Not text: like a media file, its path is what can be copied.
            if (status === "binary") return attachment.path;
            if (status !== "ready") throw new Error("it has not been read yet");
            if (truncated) throw new Error("only its first 4 MB could be read. Use Download for the whole file");
            return viewRef.current?.state.doc.toString() ?? docText;
          }}
        />
      ) : <EditorToolbar
        path={abs}
        relativePath={entry.rel}
        change={change}
        markdown={previewable && !embedded}
        viewMode={entry.viewMode}
        onViewModeChange={(mode) => setViewMode(entry.id, mode)}
        cloud={cloud}
        readOnly={readOnly}
        dirty={dirty}
        truncated={truncated}
        saveDisabled={!dirty || readOnly || !source}
        saveKeys={saveKeys}
        onSave={() => void save()}
        copyKeys={copyKeys}
        contentsDisabled={status !== "ready"}
        onCopy={() => void copyContents()}
        onDownload={() => void download()}
      />}
      {conflict && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 bg-destructive/10 px-3 py-1.5 text-body text-foreground" data-testid="editor-conflict">
          <AlertTriangle className="size-3.5 text-destructive" />
          Not saved: this file changed in the workspace since you opened it. Your changes are still here.
          <span className="ml-auto flex gap-1">
            <Button variant="outline" size="xs" onClick={() => void overwrite()}>
              Overwrite with mine
            </Button>
            <Button variant="outline" size="xs" onClick={() => void reloadFromDisk(true)}>
              Discard mine and reload
            </Button>
            <Button variant="ghost" size="xs" onClick={() => void copyContents()}>
              Copy mine
            </Button>
          </span>
        </div>
      )}
      {changedOnDisk && !conflict && (
        <div className="flex shrink-0 items-center gap-2 bg-warning/10 px-3 py-1.5 text-body text-foreground">
          <AlertTriangle className="size-3.5 text-warning" />
          This file changed on disk while you were editing.
          <Button variant="outline" size="xs" className="ml-auto" onClick={() => void reloadFromDisk(true)}>
            Reload from disk
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setChangedOnDisk(false)}>
            Keep mine
          </Button>
        </div>
      )}
      {error && <div className="shrink-0 px-3 py-1.5 text-body text-destructive">{error}</div>}
      {tooLarge && cloud && source?.readBytes && (
        <div className="flex shrink-0 items-center gap-2 px-4 py-3 text-body text-muted-foreground" data-testid="editor-too-large-download">
          <span>Files over 4 MB cannot be edited in place.</span>
          <Button variant="outline" size="sm" onClick={() => void download()}>
            <Download className="size-3.5" /> Download copy
          </Button>
        </div>
      )}
      {notice && !error && <div role="status" className="shrink-0 truncate px-3 py-1.5 text-support text-muted-foreground" data-testid="editor-notice">{notice}</div>}
      {status === "binary" && (
        <div className="p-4 text-body text-muted-foreground">
          Cannot preview {entry.name}. {cloud ? "It is binary or not UTF-8 text." : attachment ? `It is not text. Use Download to save a copy, or ${revealInFileManager} from the More menu.` : `This binary format is unsupported. Use ${revealInFileManager} to open it externally.`}
        </div>
      )}
      {status === "loading" && <div className="tx-late p-4 text-body text-muted-foreground">Loading…</div>}
      {status === "offline" && (
        <div className="p-4 text-body text-muted-foreground">Open the cloud VM to read {entry.name}. Unsaved changes are kept until then.</div>
      )}
      {preview && status === "ready" && (
        excalidraw ? (
          <div tabIndex={-1} className="min-h-0 flex-1 overflow-hidden outline-none">
            <ExcalidrawPreview content={docText} title={entry.name} />
          </div>
        ) : (
          // Focusable, so ⌥⌘C copies the file while reading its preview.
          <div tabIndex={-1} className="min-h-0 flex-1 overflow-auto scrollbar-thin py-4 pr-6 pl-12 outline-none select-text">
            <div
              ref={previewContainerRef}
              data-markdown-style={markdownStyle}
              className={cn("prose-preview", markdownStyle !== "tufte" && "max-w-[624px]")}
            >
              <Markdown
                text={docText}
                linkContext={cloud ? undefined : linkContext}
                webLinksOnly
                remoteImages={false}
                projectImages={projectImages}
              />
            </div>
          </div>
        )
      )}
      <div ref={host} className={cn("editor-pane min-h-0 flex-1 overflow-auto scrollbar-thin select-text", (status !== "ready" || preview) && "hidden")} />
      {find && createPortal(<FindBar handle={find} />, find.dom)}
      {toChat && <SelectionToChat frame={paneRef} read={readSelection} onAdd={addToChat} enabled={visible && status === "ready"} notice="Added to chat draft" />}
    </div>
  );
}
