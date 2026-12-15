import { describe, expect, it, vi } from "vitest";
import type { Turn } from "@/lib/transcript";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { resetTarget } = await import("./Chat");

const edit = (path: string) => ({
  kind: "tool",
  key: path,
  call: { callId: path, name: "Edit", toolType: "file_edit", input: {}, edits: [{ path, kind: "update", oldText: "a", newText: "b" }], result: { text: "", isError: false } },
});
const turn = (...paths: string[]) => ({ completed: true, work: paths.map(edit) }) as unknown as Turn;

describe("resetTarget (G11)", () => {
  it("counts only files inside the workspace, like the turn bar", () => {
    const turns = [turn("/repo/a.ts"), turn("/repo/b.ts", "/elsewhere/.config/tool.json", "/tmp/scratch.txt")];
    expect(resetTarget(turns, 0, "afterTurn", "/repo").files).toBe(1);
    expect(resetTarget(turns, 0, "beforeTurn", "/repo").files).toBe(2);
  });
});
