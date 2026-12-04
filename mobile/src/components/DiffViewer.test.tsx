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
});
