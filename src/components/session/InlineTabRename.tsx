import { useEffect, useRef, useState } from "react";
import { Kbd } from "@/components/ui/tooltip";
import { registerHotkey } from "@/lib/hotkeys";

/**
 * Inline tab title field (PRO-289): turns a tab's title into a compact text
 * input in place without changing the tab's width. Enter saves; Escape or
 * clicking away cancels and leaves the name unchanged; saving an empty value
 * resets the tab to its generated title.
 */
export function InlineTabTitleInput({
  initialValue,
  onSave,
  onCancel,
}: {
  initialValue: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);
  const readyRef = useRef(false);
  const latestCancel = useRef(onCancel);
  latestCancel.current = onCancel;
  const latestSave = useRef(onSave);
  latestSave.current = onSave;
  const latestValue = useRef(value);
  latestValue.current = value;

  useEffect(() => {
    const focusAndSelect = () => {
      const el = inputRef.current;
      if (!el || settledRef.current) return;
      el.focus({ preventScroll: true });
      el.select();
      readyRef.current = true;
    };
    focusAndSelect();
    // When triggered from Radix ContextMenu, focus restoration may run on the next frame.
    const raf = window.requestAnimationFrame(focusAndSelect);
    // Capture Escape globally while editing so it never interrupts an agent turn or closes overlays.
    const unbindEscape = registerHotkey(
      "escape",
      () => {
        if (settledRef.current) return false;
        settledRef.current = true;
        latestCancel.current();
        return true;
      },
      { global: true, priority: 1000 },
    );
    return () => {
      window.cancelAnimationFrame(raf);
      unbindEscape();
    };
  }, []);

  const commit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    latestSave.current(latestValue.current);
  };

  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    latestCancel.current();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      aria-label="Rename tab"
      data-testid="inline-tab-rename-input"
      value={value}
      maxLength={120}
      onChange={(event) => setValue(event.target.value)}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          commit();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          return;
        }
        // Keep arrow, Home, End and Space keys inside the field instead of tablist navigation.
        event.stopPropagation();
      }}
      onBlur={() => {
        if (!readyRef.current) return;
        cancel();
      }}
      className="h-6 min-w-0 flex-1 rounded bg-well px-1.5 text-xs text-foreground outline-none ring-1 ring-ring"
    />
  );
}

/**
 * Hint strip rendered in flow directly under the tab strip while renaming
 * (PRO-289), so it never overlaps or covers the chat's first message.
 */
export function InlineTabRenameHint({ generatedTitle }: { generatedTitle: string }) {
  return (
    <div
      role="status"
      data-testid="inline-tab-rename-hint"
      onMouseDown={(event) => event.preventDefault()}
      className="flex w-full shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-veil/60 px-3 py-1 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1">
        <Kbd>↵</Kbd>
        <span>Save</span>
      </span>
      <span className="inline-flex items-center gap-1">
        <Kbd>esc</Kbd>
        <span>Cancel</span>
      </span>
      <span className="min-w-0 truncate text-faint">
        Leave it empty to go back to the generated title (“{generatedTitle}”)
      </span>
    </div>
  );
}
