import { pty } from "@/lib/api";
import { isWindows } from "@/lib/platform";
import { peekInstance } from "@/lib/terminal";

/** Ctrl+L: the shell clears its screen and draws its prompt again, with what was typed after it. */
const CLEAR_SCREEN = "\x0c";

/**
 * Empties a shell's terminal, down to the line of its prompt.
 *
 * On Windows the text is there twice: in what is drawn here and in the console Windows keeps for the shell. Windows
 * draws all of that console again when its size changes, as when Find opens, so text cleared only here came back. The
 * shell is asked to clear it too, but only while it waits at its prompt: a command that runs would read the key as input.
 */
export async function clearTerminal(id: string): Promise<void> {
  const term = peekInstance(id)?.term;
  if (!term) return;
  term.clear();
  term.focus();
  if (!isWindows) return;
  try {
    if (!(await pty.busy([id])).includes(id)) await pty.write(id, CLEAR_SCREEN);
  } catch {
    // The terminal is clear as drawn. A shell that does not answer has no prompt to draw again.
  }
}
