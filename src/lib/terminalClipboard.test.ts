import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

const copyText = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const confirmInApp = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("./clipboard", () => ({ copyText }));
vi.mock("./confirm", () => ({ confirmInApp }));
vi.mock("./errorToasts", () => ({ showError: vi.fn() }));

import { showError } from "./errorToasts";
import { attachTerminalClipboard, pasteClipboardIntoTerminal } from "./terminalClipboard";

const WINDOWS = { mac: false, windows: true };
const LINUX = { mac: false, windows: false };
const MAC = { mac: true, windows: false };

function terminal(platform: { mac: boolean; windows: boolean }) {
  let selection = "";
  let handler: (event: KeyboardEvent) => boolean = () => true;
  const term = {
    modes: { bracketedPasteMode: false },
    getSelection: () => selection,
    clearSelection: vi.fn(() => { selection = ""; }),
    attachCustomKeyEventHandler: vi.fn((next: typeof handler) => { handler = next; }),
    paste: vi.fn(),
    input: vi.fn(),
    focus: vi.fn(),
  };
  const el = document.createElement("div");
  const detach = attachTerminalClipboard(term as unknown as Terminal, el, platform);
  const press = (init: KeyboardEventInit & { type?: string }) => {
    const event = new KeyboardEvent(init.type ?? "keydown", { cancelable: true, ...init });
    return { goesToShell: handler(event), prevented: event.defaultPrevented };
  };
  const paste = (data: { text?: string; files?: number }) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { getData: () => data.text ?? "", files: { length: data.files ?? 0 } } });
    el.dispatchEvent(event);
    return event;
  };
  return { term, press, paste, detach, select: (text: string) => { selection = text; } };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("a terminal's copy and paste keys", () => {
  it.each([["Windows", WINDOWS], ["Linux", LINUX]])("on %s copies the selection with Ctrl+C, and interrupts when nothing is selected", (_, platform) => {
    const t = terminal(platform);
    expect(t.press({ key: "c", ctrlKey: true }).goesToShell).toBe(true);
    expect(copyText).not.toHaveBeenCalled();
    t.select("npm test");
    expect(t.press({ key: "c", ctrlKey: true })).toEqual({ goesToShell: false, prevented: true });
    expect(copyText).toHaveBeenCalledWith("npm test");
    // The selection is gone, so the next press is the interrupt.
    expect(t.press({ key: "c", ctrlKey: true }).goesToShell).toBe(true);
    expect(copyText).toHaveBeenCalledTimes(1);
  });

  it("does not interrupt while the key that copied is still held", () => {
    const t = terminal(WINDOWS);
    t.select("text");
    t.press({ key: "c", ctrlKey: true });
    expect(t.press({ key: "c", ctrlKey: true, repeat: true }).goesToShell).toBe(false);
    expect(t.press({ key: "c", ctrlKey: true }).goesToShell).toBe(true);
    expect(t.press({ key: "c", ctrlKey: true, repeat: true }).goesToShell).toBe(true);
  });

  it("leaves other chords and releases of the key alone", () => {
    const t = terminal(WINDOWS);
    t.select("text");
    for (const init of [{ key: "c" }, { key: "c", ctrlKey: true, altKey: true }, { key: "C", ctrlKey: true, shiftKey: true }, { key: "c", ctrlKey: true, type: "keyup" }, { key: "d", ctrlKey: true }]) {
      expect(t.press(init).goesToShell).toBe(true);
    }
    expect(copyText).not.toHaveBeenCalled();
  });

  it("leaves Ctrl+V to the browser's paste on Windows, and to the shell on Linux", () => {
    expect(terminal(WINDOWS).press({ key: "v", ctrlKey: true })).toEqual({ goesToShell: false, prevented: false });
    expect(terminal(LINUX).press({ key: "v", ctrlKey: true }).goesToShell).toBe(true);
  });

  it("takes no key on macOS, where Ctrl is only the shell's", () => {
    expect(terminal(MAC).term.attachCustomKeyEventHandler).not.toHaveBeenCalled();
  });
});

describe("pasting into a terminal", () => {
  it("pastes one line at once and asks about several", async () => {
    const t = terminal(WINDOWS);
    expect(t.paste({ text: "git status" }).defaultPrevented).toBe(true);
    expect(t.term.paste).toHaveBeenCalledWith("git status");
    confirmInApp.mockResolvedValueOnce(false);
    t.paste({ text: "one\ntwo" });
    await Promise.resolve();
    expect(confirmInApp).toHaveBeenCalledWith(expect.objectContaining({ title: "Paste 2 lines into terminal?" }));
    expect(t.term.paste).toHaveBeenCalledTimes(1);
  });

  it("types nothing into a terminal closed while it asked", async () => {
    let answer!: (yes: boolean) => void;
    confirmInApp.mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve; }));
    const t = terminal(WINDOWS);
    t.paste({ text: "one\ntwo" });
    t.detach();
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.term.paste).not.toHaveBeenCalled();
  });

  it("hands Ctrl+V to the program for a picture on Windows, so an agent can still take it", () => {
    const windows = terminal(WINDOWS);
    expect(windows.paste({ files: 1 }).defaultPrevented).toBe(true);
    expect(windows.term.input).toHaveBeenCalledWith("\x16");
    const mac = terminal(MAC);
    expect(mac.paste({ files: 1 }).defaultPrevented).toBe(false);
    expect(mac.term.input).not.toHaveBeenCalled();
    const empty = terminal(WINDOWS);
    empty.paste({});
    expect(empty.term.input).not.toHaveBeenCalled();
  });

  it("pastes the clipboard from the menu, and says why when it cannot be read", async () => {
    const readText = vi.fn().mockResolvedValue("ls");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const t = terminal(WINDOWS);
    await pasteClipboardIntoTerminal(t.term as unknown as Terminal);
    expect(t.term.paste).toHaveBeenCalledWith("ls");
    readText.mockRejectedValueOnce(new Error("Not allowed"));
    await pasteClipboardIntoTerminal(t.term as unknown as Terminal);
    expect(showError).toHaveBeenCalledWith("Couldn’t paste into the terminal", expect.any(Error));
  });
});
