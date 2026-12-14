import {
  createElement,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { PluginGlyph } from "@/components/skills/PluginLogo";
import { findCatalogPluginForCommand } from "@/lib/pluginCatalog";
import { leadingCommandChip, slashCommandIcon, type SlashIconSource } from "./slashCommands";

/**
 * A chip that sits over a leading `/command ` in a plain textarea composer.
 *
 * The draft is never rewritten: the textarea still holds the exact text that is
 * sent, caret positions keep meaning the same thing to every other helper, and a
 * screen reader still reads the command. The chip covers the `/command ` prefix
 * (an opaque backdrop the colour of the composer) and the first line is indented
 * so typed text starts right after it. Backspace just after the chip removes the
 * whole command; a caret placed inside the hidden prefix is moved past it.
 */
export function useCommandChip({
  field,
  draft,
  known,
  sourceOf,
  enabled = true,
  onDraftChange,
  onCaret,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  /** Names that turn into a chip once followed by a space. */
  known: ReadonlySet<string>;
  /** Where a known name comes from, for its fallback icon. */
  sourceOf?: (name: string) => SlashIconSource | undefined;
  enabled?: boolean;
  onDraftChange: (next: string) => void;
  onCaret?: (caret: number) => void;
}) {
  const chip = useMemo(() => (enabled ? leadingCommandChip(draft, known) : null), [enabled, draft, known]);
  const coverRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState({ cover: 0, prefix: 0, left: 0, top: 0, line: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const prefix = chip ? draft.slice(0, chip.length) : "";

  const source = chip ? (sourceOf?.(chip.name) ?? "builtin") : "builtin";
  const plugin = chip && source !== "app" && source !== "builtin"
    ? findCatalogPluginForCommand(chip.name)
    : null;

  useLayoutEffect(() => {
    const el = field.current;
    const measure = measureRef.current;
    const cover = coverRef.current;
    if (!chip || !el || !measure || !cover) return;
    const style = getComputedStyle(el);
    measure.style.font = style.font;
    measure.style.letterSpacing = style.letterSpacing;
    const lineHeight = parseFloat(style.lineHeight);
    const next = {
      prefix: measure.offsetWidth,
      cover: cover.offsetWidth,
      left: parseFloat(style.paddingLeft) || 0,
      top: parseFloat(style.paddingTop) || 0,
      line: Number.isFinite(lineHeight) ? lineHeight : 0,
    };
    setBox((prev) =>
      prev.prefix === next.prefix && prev.cover === next.cover && prev.left === next.left && prev.top === next.top && prev.line === next.line
        ? prev
        : next,
    );
  }, [chip?.name, prefix, field, plugin?.name]);

  const textStyle: CSSProperties | undefined = chip && box.cover > 0 ? { textIndent: Math.max(0, box.cover - box.prefix) } : undefined;

  const removeChip = useCallback(() => {
    if (!chip) return;
    onDraftChange(draft.slice(chip.length));
    onCaret?.(0);
    requestAnimationFrame(() => {
      const el = field.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(0, 0);
    });
  }, [chip, draft, field, onCaret, onDraftChange]);

  /** Backspace at the chip's edge removes the command; true when handled. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!chip || event.key !== "Backspace" || event.nativeEvent.isComposing) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    const el = event.currentTarget;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    if (start !== end || start > chip.length) return false;
    event.preventDefault();
    removeChip();
    return true;
  };

  /** Keep a collapsed caret out of the hidden `/command ` text. */
  const onSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    if (!chip) return;
    const el = event.currentTarget;
    const start = el.selectionStart ?? 0;
    if (start === (el.selectionEnd ?? start) && start < chip.length) {
      el.setSelectionRange(chip.length, chip.length);
      onCaret?.(chip.length);
    }
  };

  const onScroll = (event: SyntheticEvent<HTMLTextAreaElement>) => setScrollTop(event.currentTarget.scrollTop);

  const overlay: ReactNode = chip ? (
    <span aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden" data-command-chip-layer>
      <span ref={measureRef} className="invisible absolute left-0 top-0 whitespace-pre">
        {prefix}
      </span>
      <span
        ref={coverRef}
        data-testid="composer-command-chip"
        data-command-chip={chip.name}
        data-plugin-chip={plugin?.name}
        className={plugin ? "absolute flex items-center bg-composer pr-1.5" : "absolute flex items-center bg-composer pr-1"}
        style={{
          left: box.left,
          top: box.top - scrollTop,
          height: box.line || undefined,
          minWidth: box.prefix || undefined,
        }}
      >
        {plugin ? (
          <span className="inline-flex h-5 min-w-0 max-w-[14rem] items-center gap-1.5 font-sans text-sm font-medium leading-none text-accent">
            <PluginGlyph name={plugin.name} icon={plugin.icon} tint={plugin.tint} className="size-4 shrink-0" />
            <span className="min-w-0 truncate">{chip.name}</span>
          </span>
        ) : (
          <span className="inline-flex h-5 min-w-0 max-w-[12rem] items-center gap-1 rounded-control bg-veil-strong px-1.5 font-mono text-xs leading-none text-foreground">
            {createElement(slashCommandIcon(chip.name, source), { className: "size-3.5 shrink-0 text-muted-foreground" })}
            <span className="min-w-0 truncate">{chip.name}</span>
          </span>
        )}
      </span>
    </span>
  ) : null;

  return { chip, overlay, textStyle, onKeyDown, onSelect, onScroll, removeChip };
}
