import { beforeEach, expect, it, vi } from "vitest";

const term = vi.hoisted(() => ({ clear: vi.fn(), focus: vi.fn() }));
const pty = vi.hoisted(() => ({ busy: vi.fn(async (): Promise<string[]> => []), write: vi.fn(async () => undefined) }));
const platform = vi.hoisted(() => ({ isWindows: true }));
vi.mock("@/lib/terminal", () => ({ peekInstance: (id: string) => (id === "gone" ? undefined : { term }) }));
vi.mock("@/lib/api", () => ({ pty }));
vi.mock("@/lib/platform", () => platform);

import { clearTerminal } from "./clearTerminal";

beforeEach(() => { vi.clearAllMocks(); platform.isWindows = true; });

it("on Windows also has the waiting shell clear the screen that Windows keeps, so a resize cannot bring the text back", async () => {
  await clearTerminal("s1:shell-1");
  expect(term.clear).toHaveBeenCalledTimes(1);
  expect(term.focus).toHaveBeenCalledTimes(1);
  expect(pty.write).toHaveBeenCalledExactlyOnceWith("s1:shell-1", "\x0c");
});

it("sends nothing to a command that is running", async () => {
  pty.busy.mockResolvedValueOnce(["s1:shell-1"]);
  await clearTerminal("s1:shell-1");
  expect(term.clear).toHaveBeenCalledTimes(1);
  expect(pty.write).not.toHaveBeenCalled();
});

it("sends nothing when it cannot tell whether a command is running", async () => {
  pty.busy.mockRejectedValueOnce(new Error("no answer"));
  await clearTerminal("s1:shell-1");
  expect(pty.write).not.toHaveBeenCalled();
});

it("only clears what is drawn on the other systems, and does nothing for a terminal that is gone", async () => {
  platform.isWindows = false;
  await clearTerminal("s1:shell-1");
  expect(term.clear).toHaveBeenCalledTimes(1);
  await clearTerminal("gone");
  expect(term.clear).toHaveBeenCalledTimes(1);
  expect(pty.busy).not.toHaveBeenCalled();
  expect(pty.write).not.toHaveBeenCalled();
});
