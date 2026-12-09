import { describe, expect, it } from "vitest";
import type { Turn } from "@/lib/transcript";
import { editLineCounts, isPathInsideRoot, turnFileChanges } from "./turnChanges";

const call = (edits: object[], isError = false) => ({ callId: "c", name: "Edit", toolType: "file_edit", input: {}, edits, result: { text: "", isError } });

describe("turnFileChanges", () => {
  it("adds up each file's edits in the order the turn touched them", () => {
    const turn = {
      work: [
        { kind: "tool", key: "a", call: call([{ path: "/r/a.css", kind: "update", oldText: "x\ny", newText: "x\nz\nw" }]) },
        { kind: "text", key: "t", text: "ok", seq: 1 },
        { kind: "tool_group", key: "g", name: "Edit", calls: [call([{ path: "/r/b.html", kind: "create", newText: "1\n2" }]), call([{ path: "/r/a.css", kind: "update", oldText: "q", newText: "" }])] },
        { kind: "tool", key: "f", call: call([{ path: "/r/c.ts", kind: "update", oldText: "a", newText: "b" }], true) },
      ],
    } as unknown as Turn;
    expect(turnFileChanges(turn)).toEqual([
      { path: "/r/a.css", kind: "update", added: 2, removed: 2 },
      { path: "/r/b.html", kind: "create", added: 2, removed: 0 },
    ]);
  });

  it("counts a patch's own lines", () => {
    expect(editLineCounts({ unified: "--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n d" })).toEqual({ added: 2, removed: 1 });
  });

  it.each([
    ["--- a/x\n+++ b/x\n@@ -1 +1 @@\n---counter;\n+++counter;\n", 1, 1],
    ["@@\n----\n+replacement\n", 1, 1],
    ["---counter;\n+++counter;\n", 1, 1],
    ["--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- literal content\n+++ literal content\n", 1, 1],
  ])("counts header-like content in %s", (unified, added, removed) => {
    expect(editLineCounts({ unified })).toEqual({ added, removed });
  });

  it("extracts fallback file edits from ACP/harness tool inputs when structured edits are absent", () => {
    const turn = {
      work: [
        {
          kind: "tool",
          key: "read-only",
          call: { callId: "r1", name: "File package.json", toolType: "file_read", input: { Path: "/repo/package.json" }, result: { text: "{}" } },
        },
        {
          kind: "tool",
          key: "edit-single",
          call: {
            callId: "e1",
            name: "File apps/api/package.json",
            toolType: "other",
            input: { Path: "/repo/apps/api/package.json", Target: "\"version\": \"0.0.1\"", Replacement: "\"version\": \"0.0.2\"\n\"private\": true" },
            result: { text: "ok" },
          },
        },
        {
          kind: "tool",
          key: "edit-multi",
          call: {
            callId: "e2",
            name: "edit_file",
            toolType: "file_edit",
            input: {
              Path: "/repo/src/app.ts",
              Edits: [
                { Target: "const a = 1;", Replacement: "const a = 2;\nconst b = 3;" },
                { Target: "old();", Replacement: "" },
              ],
            },
            result: { text: "ok" },
          },
        },
        {
          kind: "tool",
          key: "write-new",
          call: {
            callId: "w1",
            name: "write_file",
            toolType: "file_edit",
            input: { Path: "/repo/src/new.ts", Content: "export const x = 1;\nexport const y = 2;" },
            result: { text: "ok" },
          },
        },
      ],
    } as unknown as Turn;
    expect(turnFileChanges(turn)).toEqual([
      { path: "/repo/apps/api/package.json", kind: "update", added: 2, removed: 1 },
      { path: "/repo/src/app.ts", kind: "update", added: 2, removed: 2 },
      { path: "/repo/src/new.ts", kind: "create", added: 2, removed: 0 },
    ]);
  });
});

describe("turnFileChanges workspace filter", () => {
  const edit = (path: string) => ({ kind: "tool", key: path, call: call([{ path, kind: "update", oldText: "a", newText: "b" }]) });

  it("keeps only files inside the session workspace root", () => {
    const turn = {
      work: [edit("/repo/src/a.ts"), edit("/other/b.ts"), edit("src/c.ts"), edit("/repo-two/d.ts"), edit("../escape.ts")],
    } as unknown as Turn;
    expect(turnFileChanges(turn, "/repo").map((c) => c.path)).toEqual(["/repo/src/a.ts", "src/c.ts"]);
  });

  it("keeps every file when no root is known", () => {
    const turn = { work: [edit("/repo/a.ts"), edit("/other/b.ts")] } as unknown as Turn;
    expect(turnFileChanges(turn).map((c) => c.path)).toEqual(["/repo/a.ts", "/other/b.ts"]);
  });

  it.each([
    ["C:\\Work\\repo\\src\\a.ts", "C:\\Work\\repo", true],
    ["c:/work/repo/src/a.ts", "C:\\Work\\Repo\\", true],
    ["C:\\Work\\repo-old\\a.ts", "C:\\Work\\repo", false],
    ["D:\\Work\\repo\\a.ts", "C:\\Work\\repo", false],
    ["src\\a.ts", "C:\\Work\\repo", true],
    ["./src/a.ts", "/repo", true],
    ["/repo/src/../../etc/x", "/repo", false],
    ["/repo", "/repo/", true],
    ["/Repo/a.ts", "/repo", false],
  ])("isPathInsideRoot(%s, %s) is %s", (path, root, inside) => {
    expect(isPathInsideRoot(path, root)).toBe(inside);
  });
});
