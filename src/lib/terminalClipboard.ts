import type { Terminal } from "@xterm/xterm";
import { copyText } from "./clipboard";
import { confirmInApp } from "./confirm";
import { showError } from "./errorToasts";
import { isMac, isWindows } from "./platform";
import { formatTerminalPastePreview, sanitizeTerminalPaste } from "./terminalDrop";

/** What Ctrl+V sends to a program that reads the clipboard itself, as an agent's CLI does for a picture. */
const CTRL_V = "\x16";
const disposed = new WeakSet<Terminal>();

/** Copies what is selected and lets the selection go. False when nothing is selected. */
export function copyTerminalSelection(term: Terminal): boolean {
  const text = term.getSelection();
  if (!text) return false;
  term.clearSelection();
  void copyText(text).catch((error) => showError("Couldn’t copy from the terminal", error));
  return true;
}

/** Types `raw` into the program as a paste, without control characters; more than one line is asked about first. */
export async function pasteIntoTerminal(term: Terminal, raw: string): Promise<void> {
  const prepared = sanitizeTerminalPaste(raw, term.modes.bracketedPasteMode);
  if (!prepared.text) return;
  if (!prepared.multiLine) return term.paste(prepared.text);
  const note = prepared.strippedControls ? "Control characters were removed for safety.\n\n" : "";
  const confirmed = await confirmInApp({
    title: `Paste ${prepared.lines} lines into terminal?`,
    body: `${note}${formatTerminalPastePreview(prepared.text)}`,
    action: "Paste",
    cancel: "Cancel",
  });
  if (!confirmed || disposed.has(term)) return;
  term.paste(prepared.text);
  term.focus();
}

/** Paste from the terminal's own menu, where no paste event brings the text. */
export async function pasteClipboardIntoTerminal(term: Terminal): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    if (!disposed.has(term)) await pasteIntoTerminal(term, text);
  } catch (error) {
    showError("Couldn’t paste into the terminal", error);
  }
}

/**
 * Copy and paste keys where Ctrl is also the shell's modifier. With text selected Ctrl+C copies it, else it
 * interrupts as always. On Windows Ctrl+V pastes, as its terminals do; on Linux Ctrl+Shift+V does, and Ctrl+V stays
 * the shell's. On macOS ⌘C and ⌘V never reach the shell, so nothing is taken there.
 */
export function attachTerminalClipboard(term: Terminal, el: HTMLElement, platform = { mac: isMac, windows: isWindows }): () => void {
  let copied = false;
  if (!platform.mac) {
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return true;
      const key = event.key.toLowerCase();
      if (key === "c") {
        // Held a moment too long, the key that copied must not go on to interrupt the program.
        if (event.repeat && copied) return false;
        copied = copyTerminalSelection(term);
        if (copied) event.preventDefault();
        return !copied;
      }
      // Left to the browser, whose paste event is handled below.
      return !(key === "v" && platform.windows);
    });
  }
  const onPaste = (event: ClipboardEvent) => {
    const raw = event.clipboardData?.getData("text/plain");
    if (!raw) {
      if (platform.windows && event.clipboardData?.files.length) {
        event.preventDefault();
        event.stopImmediatePropagation();
        term.input(CTRL_V);
      }
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    void pasteIntoTerminal(term, raw);
  };
  el.addEventListener("paste", onPaste, true);
  return () => {
    disposed.add(term);
    el.removeEventListener("paste", onPaste, true);
  };
}
