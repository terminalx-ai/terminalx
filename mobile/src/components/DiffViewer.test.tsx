// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { RemoteGit, type RemoteChangedFile } from "@terminalx/portable/workspaceGit";
import { detectLanguageFromPath, tokenizeCodeLine } from "./CodeView";
import {
  DiffViewer,
  buildChangedFileTree,
  buildDiffFromContents,
  buildSplitDiffPairs,
  buildUnifiedDiffRows,
  diffTones,
  loadRemoteFileDiff,
  loadWorkspaceDirectory,
  loadWorkspaceFileRows,
  parseUnifiedDiff,
} from "./DiffViewer";

vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("../ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette: {
      page: "#111113",
      card: "#1a1a1d",
      raised: "#212124",
      selected: "#2c2c30",
      ink: "#f2f2f3",
      muted: "#a0a0a6",
      faint: "#6b6b72",
      accent: "#e3b45e",
      accentInk: "#1a1204",
      success: "#55b979",
      warning: "#d6a744",
      info: "#5b8def",
      danger: "#db695f",
      border: "#333338",
      terminal: "#050506",
    },
    setName: () => undefined,
  }),
}));

describe("CodeView syntax tokenizer & language detection", () => {
  it("detects languages from file paths", () => {
    expect(detectLanguageFromPath("src/app/index.tsx")).toBe("typescript");
    expect(detectLanguageFromPath("src-tauri/src/main.rs")).toBe("rust");
    expect(detectLanguageFromPath("ios/TxWebSocketModule.swift")).toBe("swift");
    expect(detectLanguageFromPath("android/TxTerminalModule.kt")).toBe("kotlin");
    expect(detectLanguageFromPath("Dockerfile")).toBe("shell");
  });

  it("tokenizes keywords, strings, numbers, types, and comments losslessly", () => {
    const line = 'const answer: UserConfig = 42; // "comment"';
    const tokens = tokenizeCodeLine(line, "typescript");
    expect(tokens.map((t) => t.text).join("")).toBe(line);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
    expect(tokens.some((t) => t.kind === "type" && t.text === "UserConfig")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(tokens.some((t) => t.kind === "comment" && t.text.includes("//"))).toBe(true);
  });
});

describe("DiffViewer parsing, hunk mapping, split view & expandable context", () => {
  const samplePatch = [
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -1,4 +1,5 @@",
    " export function greet(name: string) {",
    "-  return 'hi ' + name;",
    "+  const clean = name.trim();",
    "+  return `hello ${clean}`;",
    " }",
  ].join("\n");

  it("parses unified diff hunks with exact old/new line numbers and +/- stats", () => {
    const parsed = parseUnifiedDiff(samplePatch);
    expect(parsed.path).toBe("src/example.ts");
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0].lines).toEqual([
      { kind: "context", text: "export function greet(name: string) {", oldNumber: 1, newNumber: 1 },
      { kind: "del", text: "  return 'hi ' + name;", oldNumber: 2, newNumber: null },
      { kind: "add", text: "  const clean = name.trim();", oldNumber: null, newNumber: 2 },
      { kind: "add", text: "  return `hello ${clean}`;", oldNumber: null, newNumber: 3 },
      { kind: "context", text: "}", oldNumber: 3, newNumber: 4 },
    ]);
  });

  it("builds split diff pairs aligning deletions alongside additions", () => {
    const parsed = parseUnifiedDiff(samplePatch);
    const pairs = buildSplitDiffPairs(parsed);
    expect(pairs[0].hunkHeader).toBe("@@ -1,4 +1,5 @@");
    expect(pairs[1].left?.text).toBe("export function greet(name: string) {");
    expect(pairs[1].right?.text).toBe("export function greet(name: string) {");
    expect(pairs[2].left?.kind).toBe("del");
    expect(pairs[2].right?.kind).toBe("add");
    expect(pairs[3].left).toBeNull();
    expect(pairs[3].right?.text).toBe("  return `hello ${clean}`;");
  });

  it("computes expandable context gaps between distant hunks and expands them in place", () => {
    const beforeLines = Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1};`);
    const afterLines = [...beforeLines];
    afterLines[1] = "const line2 = 200;";
    afterLines[18] = "const line19 = 1900;";

    const diff = buildDiffFromContents("src/big.ts", beforeLines.join("\n"), afterLines.join("\n"), {
      contextLines: 2,
    });
    expect(diff.hunks).toHaveLength(2);

    const collapsed = buildUnifiedDiffRows(diff, { tones: diffTones(false) });
    const gapRow = collapsed.find((r) => r.expandable);
    expect(gapRow?.expandable).toBeDefined();
    expect(gapRow!.expandable!.hiddenCount).toBeGreaterThan(0);

    const expanded = buildUnifiedDiffRows(diff, {
      tones: diffTones(false),
      expandedGapIds: new Set([gapRow!.expandable!.gapId]),
    });
    expect(expanded.find((r) => r.id === gapRow!.id)).toBeUndefined();
    expect(expanded.some((r) => r.text === "const line10 = 10;")).toBe(true);
  });

  it("builds a sorted file tree from RemoteChangedFile[]", () => {
    const files: RemoteChangedFile[] = [
      { path: "README.md", status: "modified", additions: 2, deletions: 1 },
      { path: "src/ui/Markdown.tsx", status: "modified", additions: 10, deletions: 3 },
      { path: "src/components/DiffViewer.tsx", status: "added", additions: 50, deletions: 0 },
    ];
    const tree = buildChangedFileTree(files);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(["directory:src", "file:README.md"]);
    expect(tree[0].children.map((n) => n.name)).toEqual(["components", "ui"]);
  });
});

describe("@terminalx/portable workspaceGit & workspaceFiles integration", () => {
  it("loads file diff via RemoteGit.fileContents and workspace files via workspaceFiles", async () => {
    const rpcClient: WorkspaceRpcClient = {
      call: vi.fn(async (method: string) => {
        if (method === "git.fileContents") {
          return { before: "const a = 1;\n", after: "const a = 2;\n" };
        }
        if (method === "fs.read") {
          return { path: "src/app.ts", size: 12, version: "v1", offset: 0, eof: true, etag: "e1", text: "const x = 1;" };
        }
        if (method === "fs.list") {
          return {
            path: "src",
            truncated: false,
            entries: [
              { name: "z.ts", path: "src/z.ts", kind: "file", size: 10, modifiedMs: 1 },
              { name: "components", path: "src/components", kind: "directory", size: 0, modifiedMs: 1 },
            ],
          };
        }
        throw new Error(`unexpected method ${method}`);
      }) as WorkspaceRpcClient["call"],
      mutate: vi.fn(),
    } as unknown as WorkspaceRpcClient;

    const git = new RemoteGit(rpcClient, ".");
    const diff = await loadRemoteFileDiff(
      git,
      { path: "src/app.ts", status: "modified", additions: 1, deletions: 1 },
      "HEAD",
      null,
    );
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);

    const fileResult = await loadWorkspaceFileRows(rpcClient, "src/app.ts");
    expect(fileResult.language).toBe("typescript");
    expect(fileResult.rows).toHaveLength(1);
    expect(fileResult.rows[0].number).toBe(1);

    const dirEntries = await loadWorkspaceDirectory(rpcClient, "src");
    expect(dirEntries.map((e) => e.name)).toEqual(["components", "z.ts"]);
  });
});

describe("DiffViewer component rendering", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders unified diff, toggles to split diff, and expands collapsed context", async () => {
    const beforeLines = Array.from({ length: 16 }, (_, i) => `const row${i + 1} = ${i + 1};`);
    const afterLines = [...beforeLines];
    afterLines[1] = "const row2 = 222;";
    afterLines[14] = "const row15 = 1555;";

    await act(async () => {
      root.render(
        <DiffViewer
          path="src/demo.ts"
          before={beforeLines.join("\n")}
          after={afterLines.join("\n")}
          files={[{ path: "src/demo.ts", status: "modified", additions: 2, deletions: 2 }]}
        />,
      );
    });

    expect(container.textContent).toContain("src/demo.ts");
    expect(container.textContent).toContain("+2");
    expect(container.textContent).toContain("-2");
    expect(container.textContent).not.toContain("const row8 = 8;");

    // Click expand hidden lines
    const expandBtn = container.querySelector('[data-testid^="expand-gap-"]') as HTMLElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    expect(container.textContent).toContain("const row8 = 8;");

    // Toggle to split mode
    const splitToggle = container.querySelector('[aria-label="Switch to split diff"]') as HTMLElement | null;
    expect(splitToggle).not.toBeNull();
    await act(async () => {
      splitToggle!.click();
    });
    expect(container.querySelector('[aria-label="Split diff"]')).not.toBeNull();
  });

  it("virtualizes SplitDiffSurface on 5,000-line diffs, supports gap expansion, and avoids re-rendering rows on reviewed toggle", async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `export const item_${i} = ${i};`);
    const diff = buildDiffFromContents("src/huge-new.ts", "", lines.join("\n") + "\n");
    const onToggleReviewed = vi.fn();

    await act(async () => {
      root.render(
        <DiffViewer
          diff={diff}
          initialMode="split"
          reviewedPaths={new Set()}
          canToggleReviewed
          onToggleReviewed={onToggleReviewed}
        />,
      );
    });

    const splitSurface = container.querySelector('[aria-label="Split diff"]');
    expect(splitSurface).not.toBeNull();
    // Virtualized FlatList mounts only the initial viewport window, not all 5,000 rows.
    expect(container.textContent).toContain("export const item_0 = 0;");
    expect(container.textContent).not.toContain("export const item_4999 = 4999;");
    const initialNodes = container.querySelectorAll("*").length;
    expect(initialNodes).toBeLessThan(3000);

    // Capture a rendered row DOM node to verify toggling reviewedPaths preserves it without remounting or exploding nodes.
    const firstCodeNode = Array.from(container.querySelectorAll("*")).find(
      (el) => el.children.length === 0 && el.textContent?.trim() === "item_0",
    );
    expect(firstCodeNode).toBeDefined();

    await act(async () => {
      root.render(
        <DiffViewer
          diff={diff}
          initialMode="split"
          reviewedPaths={new Set(["src/huge-new.ts"])}
          canToggleReviewed
          onToggleReviewed={onToggleReviewed}
        />,
      );
    });

    const afterToggleNodes = container.querySelectorAll("*").length;
    expect(afterToggleNodes).toBeLessThan(3000);
    expect(container.contains(firstCodeNode!)).toBe(true);
    const reviewedBtn = container.querySelector(
      '[aria-label="Unmark src/huge-new.ts as reviewed"]',
    ) as HTMLElement | null;
    expect(reviewedBtn).not.toBeNull();
    await act(async () => {
      reviewedBtn!.click();
    });
    expect(onToggleReviewed).toHaveBeenCalledWith("src/huge-new.ts", false);

    // Toggle from split back to unified mode cleanly.
    const unifiedToggle = container.querySelector('[aria-label="Switch to unified diff"]') as HTMLElement | null;
    expect(unifiedToggle).not.toBeNull();
    await act(async () => {
      unifiedToggle!.click();
    });
    expect(container.querySelector('[aria-label="Unified diff"]')).not.toBeNull();
  });

  it("expands collapsed context gaps directly inside virtualized SplitDiffSurface", async () => {
    const beforeLines = Array.from({ length: 18 }, (_, i) => `const splitRow${i + 1} = ${i + 1};`);
    const afterLines = [...beforeLines];
    afterLines[1] = "const splitRow2 = 222;";
    afterLines[16] = "const splitRow17 = 1777;";

    await act(async () => {
      root.render(
        <DiffViewer
          path="src/split-gap.ts"
          before={beforeLines.join("\n")}
          after={afterLines.join("\n")}
          initialMode="split"
        />,
      );
    });

    expect(container.querySelector('[aria-label="Split diff"]')).not.toBeNull();
    expect(container.textContent).not.toContain("const splitRow9 = 9;");

    const expandBtn = container.querySelector('[data-testid^="expand-gap-"]') as HTMLElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    expect(container.textContent).toContain("const splitRow9 = 9;");
  });
});

function lcsLengthOracle(a: string[], b: string[]): number {
  const cols = b.length + 1;
  const dp = new Int32Array((a.length + 1) * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * cols + j] =
        a[i] === b[j]
          ? dp[(i + 1) * cols + (j + 1)] + 1
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
    }
  }
  return dp[0];
}

function reconstructFromDiff(diff: ReturnType<typeof buildDiffFromContents>): {
  before: string[];
  after: string[];
} {
  const rows = buildUnifiedDiffRows(diff, {
    tones: diffTones(false),
    expandedGapIds: new Set(
      buildUnifiedDiffRows(diff, { tones: diffTones(false) })
        .filter((r) => r.expandable)
        .map((r) => r.expandable!.gapId),
    ),
  });
  const before: string[] = [];
  const after: string[] = [];
  for (const row of rows) {
    if (row.hunk || row.expandable) continue;
    if (row.sign === "−") {
      before.push(row.text);
    } else if (row.sign === "+") {
      after.push(row.text);
    } else {
      before.push(row.text);
      after.push(row.text);
    }
  }
  return { before, after };
}

describe("buildDiffFromContents linear-space Myers diff & edge cases", () => {
  it("diffs a 5,000-line file with 2 distant edits into +2/-2, 2 hunks, and 21 unified rows without DP bailout", () => {
    const beforeLines = Array.from(
      { length: 5000 },
      (_, i) => `export const compute_${i} = (n: number) => n + ${i};`,
    );
    const afterLines = [...beforeLines];
    afterLines[10] = "export const compute_10 = (n: number) => n * 2 + 10;";
    afterLines[4990] = "export const compute_4990 = (n: number) => n * 2 + 4990;";

    const diff = buildDiffFromContents(
      "src/large.ts",
      beforeLines.join("\n") + "\n",
      afterLines.join("\n") + "\n",
    );

    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks[0].header).toBe("@@ -8,7 +8,7 @@");
    expect(diff.hunks[1].header).toBe("@@ -4988,7 +4988,7 @@");

    const rows = buildUnifiedDiffRows(diff, { tones: diffTones(false), language: "typescript" });
    expect(rows).toHaveLength(21);
    // Tokenization is deferred lazily to CodeView instead of running eagerly on buildUnifiedDiffRows.
    expect(rows.every((r) => r.tokens === undefined)).toBe(true);

    const pairs = buildSplitDiffPairs(diff);
    expect(pairs).toHaveLength(18);
  });

  it("handles empty, identical, new, deleted, CRLF, and trailing-newline edge cases", () => {
    const empty = buildDiffFromContents("empty.ts", "", "");
    expect(empty.additions).toBe(0);
    expect(empty.deletions).toBe(0);
    expect(empty.hunks).toEqual([]);

    const identical = buildDiffFromContents("same.ts", "a\nb\n", "a\nb\n");
    expect(identical.additions).toBe(0);
    expect(identical.deletions).toBe(0);
    expect(identical.hunks).toEqual([]);

    const newFile = buildDiffFromContents("new.ts", null, "one\ntwo\nthree\n", { status: "added" });
    expect(newFile.additions).toBe(3);
    expect(newFile.deletions).toBe(0);
    expect(newFile.hunks).toHaveLength(1);
    expect(newFile.hunks[0].header).toBe("@@ -1,0 +1,3 @@");

    const deletedFile = buildDiffFromContents("old.ts", "one\ntwo\n", null, { status: "deleted" });
    expect(deletedFile.additions).toBe(0);
    expect(deletedFile.deletions).toBe(2);
    expect(deletedFile.hunks).toHaveLength(1);
    expect(deletedFile.hunks[0].header).toBe("@@ -1,2 +1,0 @@");

    const crlf = buildDiffFromContents("crlf.ts", "a\r\nb\r\nc\r\n", "a\nb_edit\nc\n");
    expect(crlf.additions).toBe(1);
    expect(crlf.deletions).toBe(1);
    expect(crlf.hunks[0].lines.find((l) => l.kind === "del")?.text).toBe("b");
    expect(crlf.hunks[0].lines.find((l) => l.kind === "add")?.text).toBe("b_edit");

    // Trailing newline alone does not create a spurious empty-line diff; an extra blank line does.
    const trailingOnly = buildDiffFromContents("nl.ts", "a\nb\n", "a\nb");
    expect(trailingOnly.additions).toBe(0);
    expect(trailingOnly.deletions).toBe(0);

    const extraBlankLine = buildDiffFromContents("nl2.ts", "a\n\n", "a\n");
    expect(extraBlankLine.additions).toBe(0);
    expect(extraBlankLine.deletions).toBe(1);
  });

  it("degrades cleanly to bounded fallback when a large file is completely replaced", () => {
    const before = Array.from({ length: 3000 }, (_, i) => `old_line_${i}`).join("\n") + "\n";
    const after = Array.from({ length: 3000 }, (_, i) => `new_line_${i}`).join("\n") + "\n";
    const diff = buildDiffFromContents("src/rewritten.ts", before, after);
    expect(diff.additions).toBe(3000);
    expect(diff.deletions).toBe(3000);
    expect(diff.hunks).toHaveLength(1);
  });

  it("matches exact minimal LCS edit distance and reconstructs both files across 400 randomized cases", () => {
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const alphabets = [
      ["a", "b"],
      ["a", "b", "c"],
      ["a", "b", "c", "d", "e"],
      ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7"],
    ];

    for (let t = 0; t < 400; t++) {
      const alpha = alphabets[t % alphabets.length];
      const n = Math.floor(rand() * 18);
      const m = Math.floor(rand() * 18);
      const a = Array.from({ length: n }, () => alpha[Math.floor(rand() * alpha.length)]);
      const b = Array.from({ length: m }, () => alpha[Math.floor(rand() * alpha.length)]);

      const beforeText = a.length > 0 ? a.join("\n") + "\n" : "";
      const afterText = b.length > 0 ? b.join("\n") + "\n" : "";
      const diff = buildDiffFromContents("fuzz.txt", beforeText, afterText, { contextLines: 2 });

      const expectedMinEdits = a.length + b.length - 2 * lcsLengthOracle(a, b);
      expect(diff.additions + diff.deletions).toBe(expectedMinEdits);

      if (expectedMinEdits > 0) {
        const rebuilt = reconstructFromDiff(diff);
        expect(rebuilt.before).toEqual(a);
        expect(rebuilt.after).toEqual(b);

        // Deletions always precede additions within each contiguous change run so split view pairs them.
        for (const hunk of diff.hunks) {
          for (let i = 1; i < hunk.lines.length; i++) {
            const prev = hunk.lines[i - 1].kind;
            const curr = hunk.lines[i].kind;
            expect(prev === "add" && curr === "del").toBe(false);
          }
        }
      }
    }
  });
});
