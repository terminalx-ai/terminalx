import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerShortcut } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";
import { allowSelectAll, shouldPreventSelectAll } from "@/lib/selectAllGuard";
import { filterShortcutsByQuery, findShortcutsByChord, groupShortcuts } from "@/lib/shortcutSearch";
import {
  SHORTCUT_ACTIONS,
  bindingKind,
  bindingProblem,
  bindingText,
  isTerminalReserved,
  matchesShortcut,
  normalizeBinding,
  physicalChordOf,
  physicalCode,
  resolveKeymap,
  saveShortcut,
} from "@/lib/shortcuts";

const cleanups: (() => void)[] = [];

const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  localStorage.clear();
  setPrefs({ shortcuts: {} });
});

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe("PRO-138 shortcut search and chord lookup", () => {
  it("filters by action label, group, alias, and key name", () => {
    const keymap = resolveKeymap({}, false);
    const tabs = filterShortcutsByQuery(SHORTCUT_ACTIONS, keymap, "tab", false);
    expect(tabs.map((a) => a.id)).toEqual(
      expect.arrayContaining(["session.newTab", "session.nextTab", "session.previousTab", "session.closeTab", "session.reopenTab"]),
    );

    const byKey = filterShortcutsByQuery(SHORTCUT_ACTIONS, keymap, "Ctrl+K", false);
    expect(byKey.some((a) => a.id === "app.commandPalette")).toBe(true);

    const byAlias = filterShortcutsByQuery(SHORTCUT_ACTIONS, keymap, "repository", false);
    expect(byAlias.some((a) => a.id === "app.addProject")).toBe(true);

    const grouped = groupShortcuts(tabs);
    expect(grouped.length).toBeGreaterThan(0);
    expect(grouped.every((g) => g.actions.length > 0)).toBe(true);
  });

  it("finds actions by pressed chord including physical code: bindings", () => {
    const keymap = resolveKeymap({ "app.toggleSidebar": ["mod+alt+code:KeyZ"] }, false);
    expect(findShortcutsByChord(SHORTCUT_ACTIONS, keymap, "mod+k").map((a) => a.id)).toEqual(["app.commandPalette"]);
    // On AZERTY, physical KeyZ reports key "w" (here with an unused modifier combo), while physical chord is "mod+alt+code:KeyZ".
    expect(findShortcutsByChord(SHORTCUT_ACTIONS, keymap, "mod+alt+q", "mod+alt+code:KeyZ").map((a) => a.id)).toEqual([
      "app.toggleSidebar",
    ]);
  });
});

describe("PRO-138 layout-independent code: bindings", () => {
  it("normalizes, classifies, formats, and validates code: bindings", () => {
    expect(normalizeBinding("Shift+Mod+code:KeyZ")).toBe("mod+shift+code:KeyZ");
    expect(bindingKind("mod+code:KeyZ")).toBe("code");
    expect(physicalCode("mod+shift+code:KeyZ")).toBe("KeyZ");
    expect(bindingText("mod+code:KeyZ", true)).toBe("⌘Z");
    expect(bindingText("mod+code:KeyZ", false)).toBe("Ctrl+Z");
    expect(bindingProblem("app.toggleSidebar", "mod+alt+code:KeyZ", true)).toBeNull();
    // Terminal-reserved and bare character rules still apply to code: bindings.
    expect(isTerminalReserved("ctrl+code:KeyC", true)).toBe(true);
    expect(isTerminalReserved("mod+code:KeyC", false)).toBe(true);
    expect(bindingProblem("app.toggleSidebar", "code:KeyZ", true)).toMatch(/types a character/);
  });

  it("fires a code: binding on the same physical key in US QWERTY and French AZERTY layouts", () => {
    const handler = vi.fn();
    cleanups.push(registerShortcut("app.toggleSidebar", handler));
    expect(saveShortcut("app.toggleSidebar", ["mod+alt+code:KeyZ"])).toEqual({ ok: true });

    // US QWERTY: physical KeyZ sends key "z".
    const usEvent = press({ key: "z", code: "KeyZ", ctrlKey: true, altKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(matchesShortcut(usEvent, "app.toggleSidebar")).toBe(true);

    // French AZERTY: physical KeyZ sends key "w", same e.code "KeyZ".
    const azertyEvent = press({ key: "w", code: "KeyZ", ctrlKey: true, altKey: true });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(matchesShortcut(azertyEvent, "app.toggleSidebar")).toBe(true);

    // Pressing physical KeyW (which sends "z" on AZERTY) must NOT fire `code:KeyZ`.
    const wrongPhysical = press({ key: "z", code: "KeyW", ctrlKey: true, altKey: true });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(matchesShortcut(wrongPhysical, "app.toggleSidebar")).toBe(false);
    expect(physicalChordOf(azertyEvent, false)).toBe("mod+alt+code:KeyZ");
  });
});

describe("PRO-138 global ⌘A / Ctrl+A guard", () => {
  it("prevents select-all outside editable fields, terminals and the editor, and allows it inside them", () => {
    const plainDiv = document.createElement("div");
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.contentEditable = "true";

    const editorHost = document.createElement("div");
    editorHost.className = "cm-editor";
    const editorContent = document.createElement("div");
    editorHost.append(editorContent);

    const terminalHost = document.createElement("div");
    terminalHost.className = "terminal-host";
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    terminalHost.append(xterm);

    document.body.append(plainDiv, input, textarea, editable, editorHost, terminalHost);
    cleanups.push(() => {
      plainDiv.remove();
      input.remove();
      textarea.remove();
      editable.remove();
      editorHost.remove();
      terminalHost.remove();
    });

    expect(allowSelectAll(plainDiv)).toBe(false);
    expect(allowSelectAll(input)).toBe(true);
    expect(allowSelectAll(textarea)).toBe(true);
    expect(allowSelectAll(editable)).toBe(true);
    expect(allowSelectAll(editorContent)).toBe(true);
    expect(allowSelectAll(xterm)).toBe(true);

    // Ensure hotkeys listener is installed.
    cleanups.push(registerShortcut("app.toggleSidebar", () => {}));

    const blocked = press({ key: "a", code: "KeyA", ctrlKey: true }, plainDiv);
    expect(blocked.defaultPrevented).toBe(true);

    for (const allowedTarget of [input, textarea, editable, editorContent, xterm]) {
      const event = press({ key: "a", code: "KeyA", ctrlKey: true }, allowedTarget);
      expect(event.defaultPrevented).toBe(false);
    }

    // macOS Meta+A check directly via helper.
    const macEvent = new KeyboardEvent("keydown", { key: "a", code: "KeyA", metaKey: true });
    Object.defineProperty(macEvent, "target", { value: plainDiv });
    expect(shouldPreventSelectAll(macEvent, true)).toBe(true);
  });
});
