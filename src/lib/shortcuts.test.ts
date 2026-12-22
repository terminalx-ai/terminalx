import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "./prefs";
import {
  ORGANIZATION_SHORTCUTS,
  SHORTCUT_ACTIONS,
  ariaKeyShortcut,
  bindingKind,
  bindingProblem,
  bindingsOf,
  joinKeycaps,
  chordOf,
  conflictOf,
  currentKeymap,
  defaultBindings,
  isCustomized,
  isTerminalReserved,
  bindingText,
  keycaps,
  matchesShortcut,
  readOverrides,
  resetAllShortcuts,
  resetShortcut,
  resolveKeymap,
  saveShortcut,
  sendShortcut,
} from "./shortcuts";

// jsdom is not a Mac, so `mod` is Ctrl here unless a test says otherwise.
const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

beforeEach(() => {
  localStorage.clear();
  setPrefs({ shortcuts: {} });
});

describe("the shortcut registry", () => {
  it("lists every action once, each default binding owned by one action", () => {
    const actions = [...SHORTCUT_ACTIONS, ...ORGANIZATION_SHORTCUTS];
    const ids = actions.map((action) => action.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const mac of [true, false]) {
      const all = actions.flatMap((action) => defaultBindings(action.id, mac));
      expect(new Set(all).size).toBe(all.length);
    }
  });

  it.each([true, false])("keeps organization bindings separate from tab defaults and gates their overrides (mac=%s)", (mac) => {
    const enabled = resolveKeymap({}, mac, true);
    const disabled = resolveKeymap({ "organization.switch1": ["mod+1"] }, mac, false);
    ORGANIZATION_SHORTCUTS.forEach(({ id }, index) => {
      const digit = index + 1;
      const binding = mac ? `ctrl+${digit}` : `mod+alt+shift+${digit}`;
      expect(enabled[id]).toEqual([binding]);
      expect(disabled[id]).toEqual([]);
      expect(bindingProblem(id, binding, mac)).toBeNull();
    });
    expect(disabled["app.agentDashboard"]).toEqual(["mod+shift+0"]);
    expect(enabled["session.tab2"]).toEqual(["mod+shift+2"]);
    expect(saveShortcut("organization.switch1", ["mod+alt+9"], { mac })).toEqual({ ok: true });
    expect(resolveKeymap(getPrefs().shortcuts, mac, true)["organization.switch1"]).toEqual(["mod+alt+9"]);
  });

  // PRO-362: the drafts drew ⇧⌘R for the Run view, which Automations has. Its own keys are free on every platform,
  // and are none of the menu keys the system itself puts in the native menus (Edit, Hide, Minimize, Quit).
  it("gives the Run view keys no other action has, in the Go menu, and leaves Automations its own", () => {
    const action = SHORTCUT_ACTIONS.find((entry) => entry.id === "app.runView")!;
    expect(action).toMatchObject({ label: "Run view", group: "App", menu: { section: "go", label: "Run View" } });
    const system = ["mod+z", "mod+shift+z", "mod+x", "mod+c", "mod+v", "mod+a", "mod+q", "mod+h", "mod+alt+h", "mod+m", "alt+shift+space"];
    for (const mac of [true, false]) {
      const keymap = resolveKeymap({}, mac);
      expect(keymap["app.runView"]).toEqual(["mod+shift+o"]);
      expect(keymap["app.automations"]).toEqual(["mod+shift+r"]);
      const owners = SHORTCUT_ACTIONS.filter((entry) => keymap[entry.id].includes("mod+shift+o")).map((entry) => entry.id);
      expect(owners).toEqual(["app.runView"]);
      expect(system).not.toContain("mod+shift+o");
      expect(bindingProblem("app.runView", "mod+shift+o", mac)).toBeNull();
      expect(isTerminalReserved("mod+shift+o", mac)).toBe(false);
    }
    expect(keycaps("mod+shift+o", true)).toEqual(["⇧", "⌘", "O"]);
    expect(keycaps("mod+shift+o", false)).toEqual(["Ctrl", "Shift", "O"]);
  });

  // PRO-363: ⌘R runs the project's action. Off macOS Ctrl+R is the shell's history search, which a terminal keeps,
  // so the default there adds Alt; neither is another action's, a terminal's or an editing key.
  it("runs the project's action on ⌘R on macOS and Ctrl+Alt+R elsewhere, keys no other action or terminal has", () => {
    expect(SHORTCUT_ACTIONS.find((entry) => entry.id === "session.runAction")).toMatchObject({ label: "Run the project's action", group: "Session" });
    for (const [mac, chord] of [[true, "mod+r"], [false, "mod+alt+r"]] as const) {
      const keymap = resolveKeymap({}, mac);
      expect(keymap["session.runAction"]).toEqual([chord]);
      expect(SHORTCUT_ACTIONS.filter((entry) => keymap[entry.id].includes(chord)).map((entry) => entry.id)).toEqual(["session.runAction"]);
      expect(bindingProblem("session.runAction", chord, mac)).toBeNull();
      expect(isTerminalReserved(chord, mac)).toBe(false);
    }
    expect(isTerminalReserved("mod+r", false)).toBe(true);
    expect(keycaps("mod+r", true)).toEqual(["⌘", "R"]);
  });

  // The terminal drawer under the chat: physical Ctrl+` on every platform (⌃` on macOS, where ⌘` cycles windows).
  it("toggles the terminal drawer on Ctrl+` everywhere, a key no other action or the terminal has", () => {
    expect(SHORTCUT_ACTIONS.find((entry) => entry.id === "session.toggleTerminalDrawer")).toMatchObject({ label: "Toggle terminal drawer", group: "Session" });
    for (const [mac, chord] of [[true, "ctrl+`"], [false, "mod+`"]] as const) {
      const keymap = resolveKeymap({}, mac);
      expect(keymap["session.toggleTerminalDrawer"]).toEqual([chord]);
      expect(SHORTCUT_ACTIONS.filter((entry) => keymap[entry.id].includes(chord)).map((entry) => entry.id)).toEqual(["session.toggleTerminalDrawer"]);
      expect(bindingProblem("session.toggleTerminalDrawer", chord, mac)).toBeNull();
      expect(isTerminalReserved(chord, mac)).toBe(false);
      expect(keycaps(chord, mac)).toEqual(mac ? ["⌃", "`"] : ["Ctrl", "`"]);
    }
    expect(matchesShortcut(key({ key: "`", code: "Backquote", ctrlKey: true }), "session.toggleTerminalDrawer")).toBe(true);
  });

  it("gives Home a default on both platforms while respecting custom or disabled bindings", () => {
    for (const mac of [true, false]) {
      expect(resolveKeymap({}, mac)["app.home"]).toEqual(["mod+alt+0"]);
      expect(bindingProblem("app.home", "mod+alt+0", mac)).toBeNull();
      expect(isTerminalReserved("mod+alt+0", mac)).toBe(false);
      expect(resolveKeymap({ "app.home": [] }, mac)["app.home"]).toEqual([]);
      expect(resolveKeymap({ "app.home": ["mod+alt+g"] }, mac)["app.home"]).toEqual(["mod+alt+g"]);
    }
  });

  it("gives the session menu's rows actions of their own, with no keys taken from another action", () => {
    for (const mac of [true, false]) {
      const keymap = resolveKeymap({}, mac);
      for (const id of ["session.linkIssue", "session.copyLink", "session.archive"] as const) expect(keymap[id], id).toEqual([]);
      expect(keymap["session.toggleTerminalView"]).toEqual(["mod+shift+t"]);
      const owner = (chord: string) => SHORTCUT_ACTIONS.filter((entry) => keymap[entry.id].includes(chord)).map((entry) => entry.id);
      expect(owner("mod+i")).toEqual(["app.issues"]);
      expect(owner("mod+shift+c")).toEqual(["git.createPr"]);
    }
    expect(SHORTCUT_ACTIONS.find((entry) => entry.id === "session.linkIssue")).toMatchObject({ group: "Session", label: "Link an issue to the session" });
    expect(SHORTCUT_ACTIONS.find((entry) => entry.id === "session.copyLink")).toMatchObject({ group: "Session", label: "Copy a link to the session" });
  });

  // #1131 owner decision: light/dark takes the design's ⌥⌘T on macOS, so reopen moves to ⌥⇧⌘T as elsewhere;
  // off macOS light/dark keeps Ctrl+Alt+Shift+L (Ctrl+Alt+T opens a terminal on GNOME/Ubuntu).
  it.each([true, false])("keeps light/dark and reopen distinct, including Option-modified key events (mac=%s)", (mac) => {
    const keymap = resolveKeymap({}, mac);
    const toggle = mac ? "mod+alt+t" : "mod+alt+shift+l";
    const reopen = "mod+alt+shift+t";
    expect(keymap["app.toggleMode"]).toEqual([toggle]);
    expect(keymap["session.reopenTab"]).toEqual([reopen]);
    expect(keymap["session.toggleTerminalView"]).toEqual(["mod+shift+t"]);
    const modifiers = mac ? { metaKey: true } : { ctrlKey: true };
    const toggleEvent = mac
      ? key({ ...modifiers, altKey: true, key: "†", code: "KeyT" })
      : key({ ...modifiers, altKey: true, shiftKey: true, key: "L", code: "KeyL" });
    for (const [event, owner] of [
      [toggleEvent, "app.toggleMode"],
      [key({ ...modifiers, altKey: true, shiftKey: true, key: mac ? "ˇ" : "T", code: "KeyT" }), "session.reopenTab"],
    ] as const) {
      const chord = chordOf(event, mac);
      expect(SHORTCUT_ACTIONS.filter((action) => keymap[action.id].includes(chord)).map((action) => action.id)).toEqual([owner]);
      expect(bindingProblem(owner, chord, mac)).toBeNull();
    }
    expect(keycaps(toggle, mac)).toEqual(mac ? ["⌥", "⌘", "T"] : ["Ctrl", "Alt", "Shift", "L"]);
    expect(keycaps(reopen, mac)).toEqual(mac ? ["⌥", "⇧", "⌘", "T"] : ["Ctrl", "Alt", "Shift", "T"]);
  });

  it("the first five Favourites use one scheme, Alt+1–5 (⌃⌘1–5 on macOS), owned by nothing else", () => {
    for (const mac of [false, true]) {
      const keymap = resolveKeymap({}, mac);
      for (const digit of [1, 2, 3, 4, 5]) {
        const chord = mac ? `mod+ctrl+${digit}` : `alt+${digit}`;
        const owners = SHORTCUT_ACTIONS.filter((action) => keymap[action.id].includes(chord)).map((action) => action.id);
        expect(owners).toEqual([`composer.favouriteModel${digit}`]);
        expect(SHORTCUT_ACTIONS.find((action) => action.id === `composer.favouriteModel${digit}`)?.label).toBe(`Use favourite model ${digit}`);
      }
    }
  });

  it("nothing else is bound to ⌥⌘T or ⌥⇧⌘T on macOS", () => {
    const keymap = resolveKeymap({}, true);
    const owners = (chord: string) => SHORTCUT_ACTIONS.filter((action) => keymap[action.id].includes(chord)).map((action) => action.id);
    expect(owners("mod+alt+t")).toEqual(["app.toggleMode"]);
    expect(owners("mod+alt+shift+t")).toEqual(["session.reopenTab"]);
    expect(isTerminalReserved("mod+alt+t", true)).toBe(false);
    expect(isTerminalReserved("mod+alt+shift+t", true)).toBe(false);
  });

  it.each([true, false])("lets a saved binding for light/dark or reopen win over the new defaults (mac=%s)", (mac) => {
    const keymap = resolveKeymap({ "app.toggleMode": ["mod+alt+shift+l"], "session.reopenTab": ["mod+alt+t"] }, mac);
    expect(keymap["app.toggleMode"]).toEqual(["mod+alt+shift+l"]);
    expect(keymap["session.reopenTab"]).toEqual(["mod+alt+t"]);
    expect(resolveKeymap({ "app.toggleMode": [], "session.reopenTab": [] }, mac)).toMatchObject({ "app.toggleMode": [], "session.reopenTab": [] });
  });

  it("requires an explicit replacement to give the macOS light/dark chord to reopen", () => {
    expect(saveShortcut("session.reopenTab", ["mod+alt+t"], { mac: true })).toMatchObject({
      ok: false, conflict: { id: "app.toggleMode" },
    });
    expect(getPrefs().shortcuts).toEqual({});
  });

  it("covers the three kinds of binding", () => {
    expect(bindingKind("mod+k")).toBe("chord");
    expect(bindingKind("escape")).toBe("key");
    expect(bindingKind("shift+enter")).toBe("key");
    expect(bindingKind("hold:AltRight")).toBe("hold");
  });

  it("dictates on a held Right Option by default on macOS, with ⇧⌘D kept as a second binding", () => {
    expect(defaultBindings("composer.dictate", true)).toEqual(["hold:AltRight", "mod+shift+d"]);
    expect(resolveKeymap({}, true)["composer.dictate"]).toEqual(["hold:AltRight", "mod+shift+d"]);
  });

  it("keeps Ctrl+Shift+D as the only dictation default off macOS, where Right Alt is AltGr", () => {
    expect(defaultBindings("composer.dictate", false)).toEqual(["mod+shift+d"]);
    expect(resolveKeymap({}, false)["composer.dictate"]).toEqual(["mod+shift+d"]);
    expect(SHORTCUT_ACTIONS.flatMap((action) => defaultBindings(action.id, false)).some((binding) => binding.startsWith("hold:"))).toBe(false);
  });

  it("leaves every other default as it was", () => {
    const keymap = resolveKeymap({}, true);
    expect(keymap["app.commandPalette"]).toEqual(["mod+k"]);
    expect(keymap["session.previousTab"]).toEqual(["mod+shift+[", "ctrl+shift+tab"]);
    expect(keymap["composer.send"]).toEqual(["enter"]);
    expect(keymap["composer.newLine"]).toEqual(["shift+enter"]);
    expect(keymap["composer.historyPrevious"]).toEqual(["up"]);
  });

  // #427: Escape is the agent's key. It interrupts; ending the process is a separate action with no keys.
  it("puts Escape on the interrupt, and gives the hard stop no keys of its own", () => {
    for (const mac of [true, false]) {
      const keymap = resolveKeymap({}, mac);
      expect(keymap["session.interrupt"]).toEqual(["escape"]);
      expect(keymap["session.stop"]).toEqual([]);
    }
  });

  it("shows a binding as keycaps for the platform", () => {
    // macOS writes modifiers ⌃⌥⇧⌘ (PRO-400), whatever order the binding is stored in; elsewhere it is Ctrl+Alt+Shift.
    expect(keycaps("mod+shift+d", true)).toEqual(["⇧", "⌘", "D"]);
    expect(keycaps("mod+ctrl+alt+shift+k", true)).toEqual(["⌃", "⌥", "⇧", "⌘", "K"]);
    expect(bindingText("mod+shift+d", true)).toBe("⇧⌘D");
    expect(bindingText("mod+shift+d", false)).toBe("Ctrl+Shift+D");
    expect(keycaps("mod+shift+d", false)).toEqual(["Ctrl", "Shift", "D"]);
    expect(keycaps("hold:AltRight", true)).toEqual(["Right ⌥"]);
    expect(keycaps("hold:AltRight", false)).toEqual(["Right Alt"]);
    expect(keycaps("escape", true)).toEqual(["Esc"]);
  });

  it("joins keycaps into one label as each platform writes them, never running names together", () => {
    expect(joinKeycaps(["⌥", "⌘", "0"], true)).toBe("⌥⌘0");
    expect(joinKeycaps(["Ctrl", "Alt", "0"], false)).toBe("Ctrl+Alt+0");
    expect(joinKeycaps(keycaps("mod+1", false), false)).toBe("Ctrl+1");
    expect(joinKeycaps([], false)).toBe("");
    expect(bindingText("mod+enter", false)).toBe("Ctrl+⏎");
  });

  it("reads a chord from a key event, by the physical key where Shift or Option changes the glyph", () => {
    expect(chordOf(key({ key: "k", code: "KeyK", metaKey: true }), true)).toBe("mod+k");
    expect(chordOf(key({ key: "k", code: "KeyK", ctrlKey: true }), false)).toBe("mod+k");
    expect(chordOf(key({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }), true)).toBe("mod+shift+[");
    expect(chordOf(key({ key: "¡", code: "Digit1", metaKey: true, altKey: true }), true)).toBe("mod+alt+1");
    expect(chordOf(key({ key: "∫", code: "KeyB", metaKey: true, altKey: true }), true)).toBe("mod+alt+b");
    expect(chordOf(key({ key: "c", code: "KeyC", ctrlKey: true }), true)).toBe("ctrl+c");
    expect(chordOf(key({ key: "Dead", code: "KeyE", altKey: true }), true)).toBe("alt+e");
    expect(chordOf(key({ key: "!", code: "Digit1", metaKey: true, shiftKey: true }), true)).toBe("mod+shift+1");
    // A letter that came through is the layout's own: Dvorak's W sits on the comma key.
    expect(chordOf(key({ key: "w", code: "Comma", metaKey: true, altKey: true }), true)).toBe("mod+alt+w");
    expect(chordOf(key({ key: "D", code: "KeyH", metaKey: true, shiftKey: true }), true)).toBe("mod+shift+d");
    expect(chordOf(key({ key: "ArrowUp" }), true)).toBe("up");
    // A modifier on its own is not a chord.
    expect(chordOf(key({ key: "Alt", code: "AltRight", altKey: true }), true)).toBe("");
  });
});

describe("the mapping store", () => {
  it("keeps a saved Send binding when the alternate action introduces the same default", () => {
    for (const mac of [true, false]) {
      const keymap = resolveKeymap({ "composer.send": ["mod+enter"] }, mac);
      expect(keymap["composer.send"]).toEqual(["mod+enter"]);
      expect(keymap["composer.sendAlternate"]).toEqual([]);
      expect(conflictOf("mod+enter", "composer.sendAlternate", keymap)?.id).toBe("composer.send");
    }
  });

  it("detects alternate Send conflicts and saves a replacement binding", () => {
    expect(saveShortcut("composer.send", ["mod+enter"])).toMatchObject({ ok: false, conflict: { id: "composer.sendAlternate" } });
    expect(saveShortcut("composer.sendAlternate", ["mod+shift+enter"])).toEqual({ ok: true });
    expect(bindingsOf("composer.sendAlternate")).toEqual(["mod+shift+enter"]);
    expect(saveShortcut("composer.send", ["mod+enter"])).toEqual({ ok: true });
  });

  it("saves a custom chord in the preferences and resolves it at once", () => {
    expect(saveShortcut("app.toggleSidebar", ["mod+alt+b"])).toEqual({ ok: true });
    expect(getPrefs().shortcuts).toEqual({ "app.toggleSidebar": ["mod+alt+b"] });
    expect(bindingsOf("app.toggleSidebar")).toEqual(["mod+alt+b"]);
    expect(isCustomized("app.toggleSidebar")).toBe(true);
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).shortcuts).toEqual({ "app.toggleSidebar": ["mod+alt+b"] });
  });

  it("unbinds an action with an empty list", () => {
    expect(saveShortcut("app.issues", [])).toEqual({ ok: true });
    expect(bindingsOf("app.issues")).toEqual([]);
    expect(conflictOf("mod+i", "app.newSession")).toBeNull();
  });

  it("resets one action, and all of them", () => {
    saveShortcut("app.toggleSidebar", ["mod+alt+b"]);
    saveShortcut("app.issues", []);
    expect(resetShortcut("app.toggleSidebar")).toEqual({ ok: true });
    expect(bindingsOf("app.toggleSidebar")).toEqual(["mod+b"]);
    // A default is not stored, so a later version's default reaches this action.
    expect(getPrefs().shortcuts).toEqual({ "app.issues": [] });
    resetAllShortcuts();
    expect(getPrefs().shortcuts).toEqual({});
    expect(bindingsOf("app.issues")).toEqual(["mod+i"]);
  });

  it("refuses keys another action has, naming it, and changes nothing", () => {
    const result = saveShortcut("app.toggleSidebar", ["mod+k"]);
    expect(result).toMatchObject({ ok: false, binding: "mod+k", conflict: { id: "app.commandPalette", label: "Command palette" } });
    expect(getPrefs().shortcuts).toEqual({});
    expect(conflictOf("mod+k", "app.toggleSidebar")?.id).toBe("app.commandPalette");
    expect(conflictOf("mod+k", "app.commandPalette")).toBeNull();
  });

  it("replaces on request: the keys move, and no binding belongs to two actions", () => {
    expect(saveShortcut("app.toggleSidebar", ["mod+k"], { replace: true })).toEqual({ ok: true });
    expect(bindingsOf("app.toggleSidebar")).toEqual(["mod+k"]);
    expect(bindingsOf("app.commandPalette")).toEqual([]);
    const all = Object.values(currentKeymap()).flat();
    expect(new Set(all).size).toBe(all.length);
  });

  it("asks before a reset takes back a default another action uses now", () => {
    saveShortcut("app.toggleSidebar", ["mod+alt+b"]);
    saveShortcut("app.issues", ["mod+b"]);
    expect(resetShortcut("app.toggleSidebar")).toMatchObject({ ok: false, binding: "mod+b", conflict: { id: "app.issues" } });
    expect(bindingsOf("app.toggleSidebar")).toEqual(["mod+alt+b"]);
    expect(resetShortcut("app.toggleSidebar", { replace: true })).toEqual({ ok: true });
    expect(bindingsOf("app.toggleSidebar")).toEqual(["mod+b"]);
    expect(bindingsOf("app.issues")).toEqual([]);
  });

  it("ignores an action id it does not know, and leaves it stored", () => {
    setPrefs({ shortcuts: { "app.fromALaterVersion": ["mod+k"], "app.issues": ["mod+shift+i"] } });
    expect(readOverrides(getPrefs().shortcuts)).toEqual({ "app.issues": ["mod+shift+i"] });
    // The unknown id's keys take nothing from the action that has them.
    expect(bindingsOf("app.commandPalette")).toEqual(["mod+k"]);
    expect(bindingsOf("app.issues")).toEqual(["mod+shift+i"]);
    saveShortcut("app.toggleSidebar", ["mod+shift+b"]);
    expect(getPrefs().shortcuts["app.fromALaterVersion"]).toEqual(["mod+k"]);
  });

  it("survives anything stored in its place", () => {
    for (const stored of [null, "mod+k", 7, ["mod+k"], { "app.issues": "mod+i" }, { "app.issues": [7, null, ""] }]) {
      setPrefs({ shortcuts: stored as never });
      expect(bindingsOf("app.commandPalette")).toEqual(["mod+k"]);
    }
    setPrefs({ shortcuts: { "app.issues": [7, "MOD + Shift + I", "mod+shift+i"] } as never });
    expect(bindingsOf("app.issues")).toEqual(["mod+shift+i"]);
    // The typed characters are not shortcuts that can be moved.
    setPrefs({ shortcuts: { "composer.mention": ["mod+m"] } });
    expect(bindingsOf("composer.mention")).toEqual(["@"]);
  });

  it("never gives one binding to two actions, whatever is stored", () => {
    // Two stored overrides with the same keys: the first action keeps them.
    expect(resolveKeymap({ "app.newSession": ["mod+shift+y"], "app.issues": ["mod+shift+y"] }, true)).toMatchObject({ "app.newSession": ["mod+shift+y"], "app.issues": [] });
    // The reader's keys win over a default that uses them.
    expect(resolveKeymap({ "app.issues": ["mod+k"] }, true)).toMatchObject({ "app.issues": ["mod+k"], "app.commandPalette": [] });
  });

  it("takes a change made in another window at once", async () => {
    vi.resetModules();
    const prefs = await import("./prefs");
    const shortcuts = await import("./shortcuts");
    expect(shortcuts.bindingsOf("app.toggleSidebar")).toEqual(["mod+b"]);
    localStorage.setItem("raccoon.prefs", JSON.stringify({ shortcuts: { "app.toggleSidebar": ["mod+shift+b"] } }));
    window.dispatchEvent(new StorageEvent("storage", { key: "raccoon.prefs", storageArea: localStorage }));
    expect(prefs.getPrefs().shortcuts).toEqual({ "app.toggleSidebar": ["mod+shift+b"] });
    expect(shortcuts.bindingsOf("app.toggleSidebar")).toEqual(["mod+shift+b"]);
  });
});

describe("keys that cannot be a shortcut", () => {
  it("refuses the keys a terminal needs, with the reason", () => {
    for (const chord of ["ctrl+c", "ctrl+d", "ctrl+z", "ctrl+\\", "ctrl+a", "ctrl+w"]) {
      expect(isTerminalReserved(chord, true)).toBe(true);
      expect(bindingProblem("app.toggleSidebar", chord, true)).toMatch(/terminal needs/);
    }
    // Off macOS Ctrl is `mod`: the shell's own keys are refused, the app's defaults are not.
    for (const chord of ["mod+c", "mod+d", "mod+z", "mod+\\"]) {
      expect(isTerminalReserved(chord, false)).toBe(true);
      expect(bindingProblem("app.toggleSidebar", chord, false)).toMatch(/terminal needs/);
    }
    expect(isTerminalReserved("mod+b", false)).toBe(false);
    expect(isTerminalReserved("mod+c", true)).toBe(false);
    expect(isTerminalReserved("ctrl+shift+c", true)).toBe(false);

    const result = saveShortcut("app.toggleSidebar", ["ctrl+c"], { mac: true });
    expect(result).toMatchObject({ ok: false, problem: expect.stringContaining("⌃C is a key the terminal needs") });
    expect(getPrefs().shortcuts).toEqual({});
  });

  it("refuses copy, paste, undo and the like", () => {
    expect(bindingProblem("app.toggleSidebar", "mod+c", true)).toMatch(/editing text/);
    expect(bindingProblem("app.toggleSidebar", "mod+v", true)).toMatch(/editing text/);
  });

  it("refuses a key that types a character, and Option combinations on macOS", () => {
    expect(bindingProblem("app.toggleSidebar", "b", true)).toMatch(/types a character/);
    expect(bindingProblem("composer.send", "shift+a", true)).toMatch(/types a character/);
    expect(bindingProblem("app.toggleSidebar", "alt+b", true)).toMatch(/special character/);
    expect(bindingProblem("app.toggleSidebar", "alt+b", false)).toBeNull();
    expect(bindingProblem("app.toggleSidebar", "mod+alt+b", true)).toBeNull();
  });

  it("needs a modifier for a shortcut that works everywhere, but not for a key in its context", () => {
    expect(bindingProblem("app.toggleSidebar", "enter", true)).toMatch(/works everywhere/);
    expect(bindingProblem("app.toggleSidebar", "f5", true)).toBeNull();
    expect(bindingProblem("composer.send", "mod+enter", true)).toBeNull();
    expect(bindingProblem("composer.historyPrevious", "pageup", true)).toBeNull();
    expect(bindingProblem("session.interrupt", "escape", true)).toBeNull();
    expect(bindingProblem("session.interrupt", "shift+escape", true)).toBeNull();
  });

  it("never lets a bare key, Escape least of all, end the agent's process", () => {
    expect(bindingProblem("session.stop", "escape", true)).toMatch(/goes to the agent/);
    expect(bindingProblem("session.stop", "escape", false)).toMatch(/goes to the agent/);
    expect(bindingProblem("session.stop", "enter", true)).toMatch(/works everywhere/);
    expect(saveShortcut("session.stop", ["escape"], { replace: true })).toMatchObject({ ok: false });
    expect(bindingsOf("session.interrupt")).toEqual(["escape"]);
    // With a modifier it is a deliberate chord, and it is the reader's to set.
    expect(bindingProblem("session.stop", "mod+.", true)).toBeNull();
    expect(bindingProblem("session.stop", "mod+shift+escape", true)).toBeNull();
    expect(saveShortcut("session.stop", ["mod+shift+escape"])).toEqual({ ok: true });
    expect(bindingsOf("session.stop")).toEqual(["mod+shift+escape"]);
  });

  it("lets only dictation be a held modifier key, on either side", () => {
    expect(bindingProblem("composer.dictate", "hold:AltRight", true)).toBeNull();
    expect(bindingProblem("composer.dictate", "hold:ControlRight", false)).toBeNull();
    expect(bindingProblem("composer.dictate", "hold:KeyA", true)).toMatch(/cannot be held/);
    expect(bindingProblem("app.toggleSidebar", "hold:AltRight", true)).toMatch(/only works for dictation/);
  });

  it("does not let the typed characters be changed", () => {
    expect(bindingProblem("composer.mention", "mod+m", true)).toMatch(/cannot be changed/);
  });
});

describe("matching a key event to an action", () => {
  it("follows the reader's keys", () => {
    const enter = key({ key: "Enter" });
    const modEnter = key({ key: "Enter", ctrlKey: true });
    expect(matchesShortcut(enter, "composer.send")).toBe(true);
    expect(matchesShortcut(key({ key: "Enter", shiftKey: true }), "composer.send")).toBe(false);
    expect(matchesShortcut(key({ key: "Enter", shiftKey: true }), "composer.newLine")).toBe(true);
    expect(saveShortcut("composer.send", ["mod+enter"], { replace: true })).toEqual({ ok: true });
    expect(matchesShortcut(enter, "composer.send")).toBe(false);
    expect(matchesShortcut(modEnter, "composer.send")).toBe(true);
  });

  it("can send an action to an element whatever its keys are, even none", () => {
    saveShortcut("composer.send", []);
    const seen: boolean[] = [];
    const target = document.createElement("textarea");
    target.addEventListener("keydown", (e) => seen.push(matchesShortcut(e, "composer.send"), matchesShortcut(e, "composer.newLine")));
    sendShortcut("composer.send", target);
    expect(seen).toEqual([true, false]);
  });
});


describe("Overview navigation defaults", () => {
  it.each([true, false])("reserves mod+shift+0 for Overview and preserves explicit choices (mac=%s)", (mac) => {
    const defaults = resolveKeymap({}, mac);
    expect(defaults["app.agentDashboard"]).toEqual(["mod+shift+0"]);
    expect(defaults["session.tab1"]).toEqual(["mod+shift+1"]);
    expect(conflictOf("mod+shift+0", "session.tab1", defaults)?.id).toBe("app.agentDashboard");
    expect(ariaKeyShortcut("mod+1", mac)).toBe(mac ? "Meta+1" : "Control+1");
    expect(resolveKeymap({ "session.tab1": ["mod+shift+0"] }, mac)["app.agentDashboard"]).toEqual([]);
    const custom = resolveKeymap({ "app.agentDashboard": ["mod+shift+a"], "session.tab1": ["mod+1"] }, mac);
    expect(custom["app.agentDashboard"]).toEqual(["mod+shift+a"]);
    expect(custom["session.tab1"]).toEqual(["mod+1"]);
    expect(resolveKeymap({ "app.agentDashboard": [] }, mac)["app.agentDashboard"]).toEqual([]);
  });
});
