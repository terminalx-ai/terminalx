import { useState, type ReactNode } from "react";
import { Clipboard, Copy, Eraser } from "@/icons";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger, MenuKbd } from "@/components/ui/menu";
import { isMac, isWindows } from "@/lib/platform";
import { keycaps } from "@/lib/shortcuts";
import { peekInstance } from "@/lib/terminal";
import { copyTerminalSelection, pasteClipboardIntoTerminal } from "@/lib/terminalClipboard";
import { TERMINAL_KEYS } from "./TerminalTools";

const COPY_KEYS = keycaps("mod+c");
const PASTE_KEYS = keycaps(isMac || isWindows ? "mod+v" : "mod+shift+v");

/**
 * The right-click menu of a terminal. A program that reads the mouse itself (an editor, a pager) keeps its own
 * right click; Shift opens this one over it, as Shift selects text there.
 */
export function TerminalMenu({ id, onClear, children }: { id: string; /** Absent where clearing would drop a live screen. */ onClear?: () => void; children: ReactNode }) {
  const [state, setState] = useState({ selected: false, typed: true });
  const term = () => peekInstance(id)?.term;
  return (
    <ContextMenu>
      <ContextMenuTrigger
        asChild
        onContextMenu={(event) => {
          const current = term();
          if (!current || (current.modes.mouseTrackingMode !== "none" && !event.shiftKey)) return event.preventDefault();
          setState({ selected: current.hasSelection(), typed: !current.options.disableStdin });
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        aria-label="Terminal"
        // The keys go back to the shell, not to the box around it.
        onCloseAutoFocus={(event) => { event.preventDefault(); term()?.focus(); }}
      >
        <ContextMenuItem disabled={!state.selected} onSelect={() => { const current = term(); if (current) copyTerminalSelection(current); }}>
          <Copy /> Copy <MenuKbd keys={COPY_KEYS} />
        </ContextMenuItem>
        {state.typed && (
          <ContextMenuItem onSelect={() => { const current = term(); if (current) void pasteClipboardIntoTerminal(current); }}>
            <Clipboard /> Paste <MenuKbd keys={PASTE_KEYS} />
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => term()?.selectAll()}><span aria-hidden className="size-4 shrink-0" /> Select all</ContextMenuItem>
        {onClear && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onClear}>
              <Eraser /> Clear <MenuKbd keys={TERMINAL_KEYS.clear.label} />
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
