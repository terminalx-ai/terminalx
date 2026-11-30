import { getPrefs, setPrefs } from "@/lib/prefs";
import { currentKeymap, defaultBindings, type Keymap } from "@/lib/shortcuts";

export type SendKeyMode = "enter" | "mod+enter";

const ALTERNATE_WHEN_MOD_ENTER = "mod+shift+enter";

/** Which send key mode is currently active from the live composer bindings. */
export function currentSendKey(keymap: Keymap = currentKeymap()): SendKeyMode {
  return keymap["composer.send"].includes("mod+enter") ? "mod+enter" : "enter";
}

/**
 * Switch the composer's send / new-line bindings as a pair (PRO-147).
 *
 * - `"enter"`: Enter sends, Shift+Enter adds a new line, and ⌘Enter (or Ctrl+Enter)
 *   is free to be the alternate follow-up shortcut.
 * - `"mod+enter"`: ⌘Enter (or Ctrl+Enter) sends, Enter adds a new line, and the
 *   alternate follow-up shortcut moves to ⇧⌘Enter (or Ctrl+Shift+Enter) unless
 *   already customized to something else.
 */
export function setSendKey(mode: SendKeyMode): void {
  const prefs = getPrefs();
  const next: Record<string, string[]> = { ...(prefs.shortcuts ?? {}) };

  if (mode === "mod+enter") {
    next["composer.send"] = ["mod+enter"];
    next["composer.newLine"] = ["enter"];
    const currentAlt = next["composer.sendAlternate"] ?? defaultBindings("composer.sendAlternate");
    if (currentAlt.includes("mod+enter")) {
      next["composer.sendAlternate"] = [ALTERNATE_WHEN_MOD_ENTER];
    }
  } else {
    delete next["composer.send"];
    delete next["composer.newLine"];
    if (
      next["composer.sendAlternate"]?.length === 1 &&
      next["composer.sendAlternate"][0] === ALTERNATE_WHEN_MOD_ENTER
    ) {
      delete next["composer.sendAlternate"];
    }
  }

  setPrefs({ sendKey: mode, shortcuts: next });
}
