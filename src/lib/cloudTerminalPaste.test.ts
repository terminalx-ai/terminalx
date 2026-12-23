// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ isWindows: true }));
vi.mock("@/lib/platform", async (original) => ({ ...(await original<object>()), get isWindows() { return platform.isWindows; } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { fakeXterm } from "@/test/fakeAgentRuntime";
import { cloudTerminalFactory, type CloudTerminal } from "./cloudTerminals";

/** Whether the terminal itself takes a key, or leaves it to the browser. */
function keysOf(): ((event: Partial<KeyboardEvent>) => boolean) | undefined {
  let takes: ((event: KeyboardEvent) => boolean) | undefined;
  const instance = fakeXterm();
  Object.assign(instance.term, { attachCustomKeyEventHandler: (handler: typeof takes) => void (takes = handler) });
  cloudTerminalFactory("w1", { id: "cloud:w1:p1", ptyId: "p1" } as CloudTerminal, () => instance)();
  return takes as ((event: Partial<KeyboardEvent>) => boolean) | undefined;
}

describe("Ctrl+V in a cloud terminal", () => {
  it("is left to the browser on Windows, which pastes; every other key stays the terminal's", () => {
    platform.isWindows = true;
    const takes = keysOf()!;
    expect(takes({ ctrlKey: true, code: "KeyV" })).toBe(false);
    expect(takes({ ctrlKey: true, code: "KeyC" })).toBe(true);
    expect(takes({ ctrlKey: true, altKey: true, code: "KeyV" })).toBe(true);
    expect(takes({ code: "KeyV" })).toBe(true);
  });

  it("stays the terminal's where Ctrl+V does not paste", () => {
    platform.isWindows = false;
    expect(keysOf()).toBeUndefined();
  });
});
