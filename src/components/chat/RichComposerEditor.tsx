import {
  createElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, placeholder as cmPlaceholder, type DecorationSet } from "@codemirror/view";
import { defaultKeymap, history as cmHistory, historyKeymap } from "@codemirror/commands";
import { createRoot, type Root } from "react-dom/client";
import { PluginGlyph } from "@/components/skills/PluginLogo";
import { findCatalogPluginForCommand } from "@/lib/pluginCatalog";
import { deleteChipBeforeCaret, findComposerChips, type ChipParseContext, type ComposerChipToken, type PastedSnippetChip } from "@/lib/composerChips";
import { cn } from "@/lib/cn";
import { renderToStaticMarkup } from "react-dom/server";
import { slashCommandIcon, type SlashIcon, type SlashIconSource } from "./slashCommands";

/** The chips' parse context, and where each `/command` comes from for its icon (as `CommandChip` reads it). */
type EditorChipContext = ChipParseContext & { commandSourceOf?: (name: string) => SlashIconSource | undefined };

// A widget's DOM is built outside React: each icon is drawn once as static SVG markup and reused.
const iconMarkup = new Map<SlashIcon, string>();
function staticIcon(icon: SlashIcon): string {
  let markup = iconMarkup.get(icon);
  if (markup === undefined) {
    markup = renderToStaticMarkup(createElement(icon, { className: "size-3.5 shrink-0 text-muted-foreground" }));
    iconMarkup.set(icon, markup);
  }
  return markup;
}

/**
 * CodeMirror 6 widget rendering an inline atom chip for `@file`, `/cmd`,
 * `$skill`, or linked directory tokens (PRO-205).
 *
 * The document text itself remains the exact plain string the CLI reads, so
 * sent text is guaranteed byte-identical to the plain `<textarea>`. Hovering
 * any chip shows its full path (`title`), and Backspace removes it as one unit.
 */
class ComposerChipWidget extends WidgetType {
  private iconRoot: Root | null = null;

  constructor(private readonly chip: ComposerChipToken, private readonly icon: string | null = null) {
    super();
  }

  eq(other: ComposerChipWidget): boolean {
    return (
      other.chip.kind === this.chip.kind &&
      other.chip.raw === this.chip.raw &&
      other.chip.label === this.chip.label &&
      other.chip.fullPath === this.chip.fullPath &&
      other.icon === this.icon
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.setAttribute("data-composer-chip", this.chip.kind);
    span.setAttribute("data-chip-raw", this.chip.raw);
    span.setAttribute("title", this.chip.fullPath);
    span.setAttribute("contenteditable", "false");

    const plugin =
      this.chip.kind === "command" || this.chip.kind === "skill"
        ? findCatalogPluginForCommand(this.chip.raw.replace(/^\//, ""))
        : null;

    if (plugin) {
      span.setAttribute("data-plugin-chip", plugin.name);
      span.className = cn(
        "tx-composer-chip mx-0.5 inline-flex max-w-[min(260px,100%)] items-center gap-1.5 truncate rounded-control px-1 py-px align-baseline font-sans text-sm font-medium leading-snug text-accent select-none transition-colors",
      );
      const iconHost = document.createElement("span");
      iconHost.className = "inline-flex shrink-0 items-center";
      span.appendChild(iconHost);
      const root = createRoot(iconHost);
      root.render(<PluginGlyph name={plugin.name} icon={plugin.icon} tint={plugin.tint} className="size-4 shrink-0" />);
      this.iconRoot = root;
      const text = document.createElement("span");
      text.className = "min-w-0 truncate";
      text.textContent = this.chip.raw.replace(/^\//, "");
      span.appendChild(text);
      return span;
    }

    const tone =
      this.chip.kind === "file"
        ? "bg-mention/16 text-mention"
        : this.chip.kind === "dir"
          ? "bg-info/16 text-info"
          : this.chip.kind === "skill"
            ? "bg-accent/16 text-accent"
            : this.chip.kind === "thread"
              ? "bg-warning/16 text-warning"
              : "bg-veil-strong text-foreground";
    span.className = cn(
      "tx-composer-chip mx-0.5 inline-flex max-w-[min(260px,100%)] items-center gap-1 truncate rounded-control px-1.5 py-px align-baseline font-mono text-xs leading-snug select-none transition-colors",
      tone,
    );
    if (this.icon) {
      // Static markup from the app's own icon components; nothing from the draft goes into it.
      const holder = document.createElement("span");
      holder.innerHTML = this.icon;
      const svg = holder.firstElementChild;
      if (svg) {
        svg.setAttribute("aria-hidden", "true");
        span.appendChild(svg);
      }
    }
    span.appendChild(document.createTextNode(this.chip.label));
    return span;
  }

  destroy(): void {
    const root = this.iconRoot;
    this.iconRoot = null;
    if (root) {
      queueMicrotask(() => root.unmount());
    }
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function buildChipDecorations(docText: string, caret: number | null, context: EditorChipContext): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const chips = findComposerChips(docText, context, caret);
  for (const chip of chips) {
    builder.add(
      chip.from,
      chip.to,
      Decoration.replace({
        widget: new ComposerChipWidget(
          chip,
          chip.kind === "command" ? staticIcon(slashCommandIcon(chip.raw.replace(/^\//, ""), context.commandSourceOf?.(chip.raw.replace(/^\//, "")))) : null,
        ),
        inclusive: false,
      }),
    );
  }
  return builder.finish();
}

const composerTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    fontSize: "var(--text-sm, 0.875rem)",
    lineHeight: "1.625",
    maxHeight: "240px",
    overflowY: "auto",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "inherit",
    overflowX: "hidden",
  },
  ".cm-content": {
    padding: "4px 6px",
    caretColor: "currentColor",
    minHeight: "26px",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-placeholder": {
    color: "var(--color-faint, currentColor)",
    opacity: "0.75",
  },
});

export interface RichComposerEditorProps {
  value: string;
  onChange: (value: string, caret: number) => void;
  onSelectCaret: (caret: number) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLElement>) => void;
  placeholder: string;
  disabled?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  spellCheck?: boolean;
  autoCorrect?: string;
  autoCapitalize?: string;
  commandNames?: ReadonlySet<string>;
  /** Where a `/command` comes from, for its chip's icon (G9). */
  commandSourceOf?: (name: string) => SlashIconSource | undefined;
  skillNames?: ReadonlySet<string>;
  linkedDirs?: readonly string[];
  threadLabels?: Readonly<Record<string, string>>;
  pasteChips?: readonly PastedSnippetChip[];
  className?: string;
}

/**
 * Rich inline-chip composer backed by CodeMirror 6 (PRO-205).
 *
 * Exposes an imperative `HTMLTextAreaElement`-compatible handle via `forwardRef`
 * so existing composer hooks (`useComposerHistory`, `useDictationInto`,
 * `useAttachments`, `usePrMention`) work seamlessly against the rich editor.
 */
export const RichComposerEditor = forwardRef<HTMLTextAreaElement | null, RichComposerEditorProps>(function RichComposerEditor(
  {
    value,
    onChange,
    onSelectCaret,
    onKeyDown,
    onPaste,
    placeholder,
    disabled = false,
    ariaInvalid,
    ariaDescribedBy,
    spellCheck,
    autoCorrect,
    autoCapitalize,
    commandNames,
    commandSourceOf,
    skillNames,
    linkedDirs,
    threadLabels,
    pasteChips,
    className,
  },
  forwardedRef,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const composingRef = useRef(false);
  const inputListeners = useRef(new Set<EventListenerOrEventListenerObject>());
  const selectListeners = useRef(new Set<EventListenerOrEventListenerObject>());

  const latestRef = useRef({
    value,
    disabled,
    onChange,
    onSelectCaret,
    onKeyDown,
    onPaste,
    context: { commandNames, commandSourceOf, skillNames, linkedDirs, threadLabels, pasteChips } as EditorChipContext,
  });
  latestRef.current = {
    value,
    disabled,
    onChange,
    onSelectCaret,
    onKeyDown,
    onPaste,
    context: { commandNames, commandSourceOf, skillNames, linkedDirs, threadLabels, pasteChips },
  };

  const placeholderCompartment = useMemo(() => new Compartment(), []);
  const editableCompartment = useMemo(() => new Compartment(), []);
  const attrsCompartment = useMemo(() => new Compartment(), []);
  const decoCompartment = useMemo(() => new Compartment(), []);

  const buildAttrExtension = useMemo(
    () =>
      (opts: {
        disabled: boolean;
        ariaInvalid?: boolean;
        ariaDescribedBy?: string;
        spellCheck?: boolean;
        autoCorrect?: string;
        autoCapitalize?: string;
      }): Extension =>
        EditorView.contentAttributes.of({
          "data-composer": "rich",
          "aria-label": "Message",
          "aria-multiline": "true",
          ...(opts.disabled ? { "aria-disabled": "true" } : {}),
          ...(opts.ariaInvalid ? { "aria-invalid": "true" } : {}),
          ...(opts.ariaDescribedBy ? { "aria-describedby": opts.ariaDescribedBy } : {}),
          spellcheck: opts.spellCheck === false ? "false" : "true",
          autocorrect: opts.autoCorrect ?? (opts.spellCheck === false ? "off" : "on"),
          autocapitalize: opts.autoCapitalize ?? (opts.spellCheck === false ? "off" : "sentences"),
        }),
    [],
  );

  // Build an HTMLTextAreaElement-compatible imperative facade so history recall,
  // dictation, PR mention popover, and drop-zone hooks interact identically with
  // both the rich editor and the plain textarea.
  const proxyHandle = useMemo(() => {
    const dispatchTo = (set: Set<EventListenerOrEventListenerObject>, event: Event) => {
      for (const listener of [...set]) {
        if (typeof listener === "function") listener(event);
        else listener.handleEvent(event);
      }
    };
    const handle = {
      get disabled(): boolean {
        return latestRef.current.disabled;
      },
      get value(): string {
        return viewRef.current?.state.doc.toString() ?? latestRef.current.value;
      },
      set value(next: string) {
        const view = viewRef.current;
        if (!view) {
          latestRef.current.onChange(next, next.length);
          return;
        }
        const cur = view.state.doc.toString();
        if (cur === next) return;
        view.dispatch({
          changes: { from: 0, to: cur.length, insert: next },
          selection: { anchor: next.length },
        });
      },
      get selectionStart(): number {
        return viewRef.current?.state.selection.main.from ?? latestRef.current.value.length;
      },
      get selectionEnd(): number {
        return viewRef.current?.state.selection.main.to ?? latestRef.current.value.length;
      },
      get parentElement(): HTMLElement | null {
        return hostRef.current?.parentElement ?? null;
      },
      contains(node: Node | null): boolean {
        if (!node) return false;
        return node === (handle as unknown as Node) || (hostRef.current?.contains(node) ?? false);
      },
      focus(options?: FocusOptions) {
        viewRef.current?.focus();
        if (!viewRef.current) hostRef.current?.focus(options);
      },
      setSelectionRange(start: number, end: number) {
        const view = viewRef.current;
        if (!view) return;
        const max = view.state.doc.length;
        const anchor = Math.max(0, Math.min(start, max));
        const head = Math.max(0, Math.min(end, max));
        view.dispatch({ selection: { anchor, head }, scrollIntoView: true });
      },
      /** Replace `[start, end]` through a CodeMirror transaction so Ctrl+Z restores the prior state. */
      replaceRange(start: number, end: number, insert: string): boolean {
        const view = viewRef.current;
        if (!view) return false;
        const max = view.state.doc.length;
        const from = Math.max(0, Math.min(start, max));
        const to = Math.max(from, Math.min(end, max));
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          scrollIntoView: true,
        });
        return true;
      },
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "input") inputListeners.current.add(listener);
        else if (type === "select" || type === "keyup" || type === "mouseup") selectListeners.current.add(listener);
        viewRef.current?.contentDOM.addEventListener(type, listener);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        inputListeners.current.delete(listener);
        selectListeners.current.delete(listener);
        viewRef.current?.contentDOM.removeEventListener(type, listener);
      },
      dispatchEvent(event: Event): boolean {
        if (event.type === "input") dispatchTo(inputListeners.current, event);
        return viewRef.current?.contentDOM.dispatchEvent(event) ?? true;
      },
      getBoundingClientRect(): DOMRect {
        return (viewRef.current?.contentDOM ?? hostRef.current)?.getBoundingClientRect() ?? new DOMRect();
      },
    };
    return handle as unknown as HTMLTextAreaElement;
  }, []);

  useImperativeHandle(forwardedRef, () => proxyHandle, [proxyHandle]);

  const makeDecoExtension = useMemo(
    () => (ctx: EditorChipContext): Extension => {
      const compute = (view: EditorView) => {
        const docText = view.state.doc.toString();
        const sel = view.state.selection.main;
        const activeCaret = view.hasFocus && sel.empty ? sel.head : null;
        return buildChipDecorations(docText, activeCaret, ctx);
      };
      return [
        EditorView.decorations.of((view) => compute(view)),
        EditorView.atomicRanges.of((view) => compute(view)),
      ];
    },
    [],
  );

  // Mount CodeMirror EditorView once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const dispatchKeyboard = (domEvent: globalThis.KeyboardEvent): boolean => {
      if (domEvent.isComposing || composingRef.current) return false;
      let prevented = false;
      const synthetic = {
        key: domEvent.key,
        code: domEvent.code,
        metaKey: domEvent.metaKey,
        ctrlKey: domEvent.ctrlKey,
        altKey: domEvent.altKey,
        shiftKey: domEvent.shiftKey,
        nativeEvent: domEvent,
        currentTarget: proxyHandle,
        target: proxyHandle,
        preventDefault: () => {
          prevented = true;
          domEvent.preventDefault();
        },
        stopPropagation: () => domEvent.stopPropagation(),
        isDefaultPrevented: () => prevented || domEvent.defaultPrevented,
      } as unknown as KeyboardEvent<HTMLTextAreaElement>;
      latestRef.current.onKeyDown(synthetic);
      return prevented || domEvent.defaultPrevented;
    };

    const chipBackspaceExtension = keymap.of([
      {
        key: "Backspace",
        run: (view) => {
          const sel = view.state.selection.main;
          const deleted = deleteChipBeforeCaret(
            view.state.doc.toString(),
            sel.from,
            sel.to,
            latestRef.current.context,
          );
          if (!deleted) return false;
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: deleted.text },
            selection: { anchor: deleted.caret },
          });
          return true;
        },
      },
    ]);

    const state = EditorState.create({
      doc: latestRef.current.value,
      extensions: [
        composerTheme,
        cmHistory(),
        EditorView.lineWrapping,
        placeholderCompartment.of(cmPlaceholder(placeholder)),
        editableCompartment.of(EditorView.editable.of(!disabled)),
        attrsCompartment.of(
          buildAttrExtension({ disabled, ariaInvalid, ariaDescribedBy, spellCheck, autoCorrect, autoCapitalize }),
        ),
        decoCompartment.of(makeDecoExtension(latestRef.current.context)),
        EditorView.domEventHandlers({
          compositionstart: () => {
            composingRef.current = true;
            return false;
          },
          compositionend: (event, view) => {
            composingRef.current = false;
            const text = view.state.doc.toString();
            const caret = view.state.selection.main.head;
            latestRef.current.onChange(text, caret);
            void event;
            return false;
          },
          keydown: (event, view) => {
            if (event.key === "Backspace" && !event.isComposing && !composingRef.current) {
              const sel = view.state.selection.main;
              const deleted = deleteChipBeforeCaret(
                view.state.doc.toString(),
                sel.from,
                sel.to,
                latestRef.current.context,
              );
              if (deleted) {
                event.preventDefault();
                view.dispatch({
                  changes: { from: 0, to: view.state.doc.length, insert: deleted.text },
                  selection: { anchor: deleted.caret },
                });
                return true;
              }
            }
            return dispatchKeyboard(event);
          },
          paste: (event) => {
            if (!latestRef.current.onPaste) return false;
            latestRef.current.onPaste(event as unknown as ClipboardEvent<HTMLElement>);
            if (event.defaultPrevented) {
              event.stopPropagation();
              return true;
            }
            return false;
          },
        }),
        chipBackspaceExtension,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            const caret = update.state.selection.main.head;
            if (next !== latestRef.current.value) {
              latestRef.current.onChange(next, caret);
              const ev = new Event("input", { bubbles: true });
              for (const listener of [...inputListeners.current]) {
                if (typeof listener === "function") listener(ev);
                else listener.handleEvent(ev);
              }
            }
          }
          if (update.selectionSet) {
            const caret = update.state.selection.main.head;
            latestRef.current.onSelectCaret(caret);
            const ev = new Event("select", { bubbles: true });
            for (const listener of [...selectListeners.current]) {
              if (typeof listener === "function") listener(ev);
              else listener.handleEvent(ev);
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Re-creating the view would lose undo history and IME state; dynamic props reconfigure via compartments below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external `value` changes (draft restore, history recall, snippet insert, dictation, send clear) into CodeMirror
  // before parent `useLayoutEffect` hooks (e.g. `useDictationInto`) position the caret via `setSelectionRange`.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    const nextAnchor = Math.min(view.state.selection.main.head, value.length);
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      selection: { anchor: value.length === 0 ? 0 : nextAnchor },
    });
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: placeholderCompartment.reconfigure(cmPlaceholder(placeholder)) });
  }, [placeholder, placeholderCompartment]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(!disabled)) });
  }, [disabled, editableCompartment]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: attrsCompartment.reconfigure(
        buildAttrExtension({ disabled, ariaInvalid, ariaDescribedBy, spellCheck, autoCorrect, autoCapitalize }),
      ),
    });
  }, [disabled, ariaInvalid, ariaDescribedBy, spellCheck, autoCorrect, autoCapitalize, attrsCompartment, buildAttrExtension]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: decoCompartment.reconfigure(makeDecoExtension({ commandNames, commandSourceOf: latestRef.current.context.commandSourceOf, skillNames, linkedDirs, threadLabels, pasteChips })),
    });
  }, [commandNames, skillNames, linkedDirs, threadLabels, pasteChips, decoCompartment, makeDecoExtension]);

  return (
    <div
      ref={hostRef}
      data-testid="rich-composer-editor"
      className={cn("w-full min-w-0 text-sm leading-relaxed", disabled && "pointer-events-none opacity-60", className)}
    />
  );
});
