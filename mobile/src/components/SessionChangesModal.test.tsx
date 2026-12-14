// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { hostWorkspaceRpcClient, SessionChangesModal } from "./SessionChangesModal";
import { SessionHeader } from "../ui/SessionChrome";

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
  },
}));
vi.mock("expo-crypto", () => {
  let seq = 0;
  return { randomUUID: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}` };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>{children}</div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Image: ({ source, accessibilityLabel }: { source?: { uri?: string }; accessibilityLabel?: string }) => (
      <img src={source?.uri} alt={accessibilityLabel ?? ""} />
    ),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true, onSubmitEditing }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        disabled={!editable}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onSubmitEditing?.();
        }}
      />
    ),
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    useColorScheme: () => "dark",
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => (visible ? <div role="dialog">{children}</div> : null),
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState }: any) => (
      <button
        type="button"
        role={accessibilityRole === "tab" ? "tab" : "button"}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        aria-expanded={accessibilityState?.expanded}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    FlatList: ({ data, renderItem }: any) => (
      <div>{(data ?? []).map((item: unknown, index: number) => <div key={index}>{renderItem({ item, index })}</div>)}</div>
    ),
  };
});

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
  }),
}));

vi.mock("../ui/glass", () => ({
  GlassIconButton: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button type="button" aria-label={label} onClick={onPress} />
  ),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  storage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent === label,
  );

const inputByLabel = (label: string) =>
  container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;

const setInputValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("SessionChangesModal & SessionHeader wiring (PRO-609)", () => {
  it("opens from SessionHeader 'Changes / Files' action and renders DiffViewer wired to workspaceGit", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "git.repositories") {
        return { ok: true as const, value: { repositories: [{ repo: ".", branch: "main", head: "abc123", remote: null, defaultBranch: "main" }] } };
      }
      if (method === "git.workingChanges") {
        return {
          ok: true as const,
          value: {
            head: "abc123",
            truncated: false,
            files: [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 }],
          },
        };
      }
      if (method === "git.fileContents" && params?.path === "src/app.ts") {
        return {
          ok: true as const,
          value: { before: "const mode = 'old';\n", after: "const mode = 'new';\n" },
        };
      }
      return { ok: false as const, refusal: { code: "method_not_found", message: `Unexpected ${method}` } };
    });

    const client = hostWorkspaceRpcClient({ request });
    const onChanges = vi.fn();

    await act(async () => {
      root.render(
        <SessionHeader
          title="feature/mobile-diff"
          subtitle="TerminalX"
          onBack={vi.fn()}
          onView={vi.fn()}
          onChanges={onChanges}
        />,
      );
    });

    const trigger = button("Changes / Files");
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    expect(onChanges).toHaveBeenCalledOnce();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feature/mobile-diff"
          client={client}
          worktree="feature/mobile-diff"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("src/app.ts");
      expect(container.textContent).toContain("const mode = 'new';");
    });

    expect(request).toHaveBeenCalledWith("git.workingChanges", { repo: "." });
    expect(request).toHaveBeenCalledWith("git.fileContents", { path: "src/app.ts", base: "abc123", repo: "." });
  });

  it("browses workspace directories and views file contents via workspaceFiles in the Files tab", async () => {
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "git.repositories") return { repositories: [{ repo: "." }] };
      if (method === "git.workingChanges") return { head: "HEAD", truncated: false, files: [] };
      if (method === "fs.list" && params?.path === "") {
        return {
          path: "",
          truncated: false,
          entries: [
            { name: "src", path: "src", kind: "directory", size: 0, modifiedMs: null },
            { name: "README.md", path: "README.md", kind: "file", size: 22, modifiedMs: null },
          ],
        };
      }
      if (method === "fs.read" && params?.path === "README.md") {
        const content = "# TerminalX Mobile\n";
        return {
          path: "README.md",
          size: Buffer.byteLength(content, "utf8"),
          version: "v1",
          offset: 0,
          eof: true,
          etag: "e1",
          binary: false,
          mediaType: null,
          dataB64: Buffer.from(content, "utf8").toString("base64"),
        };
      }
      throw new Error(`Unexpected ${method}`);
    });
    const client = { call } as unknown as WorkspaceRpcClient;

    await act(async () => {
      root.render(
        <SessionChangesModal visible title="demo" client={client} onClose={vi.fn()} />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("No uncommitted changes.");
    });

    await act(async () => button("Files")!.click());
    await vi.waitFor(() => {
      expect(button("Open folder src")).toBeDefined();
      expect(button("Open file README.md")).toBeDefined();
    });

    await act(async () => button("Open file README.md")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("# TerminalX Mobile");
    });

    await act(async () => button("Back to files")!.click());
    await vi.waitFor(() => {
      expect(button("Open file README.md")).toBeDefined();
    });
  });

  it("handles RPC refusal cleanly via hostWorkspaceRpcClient", async () => {
    const client = hostWorkspaceRpcClient({
      request: async () => ({ ok: false, refusal: { code: "forbidden", message: "Permission denied" } }),
    });
    await expect(client.call("git.workingChanges", { repo: "." })).rejects.toThrow("Permission denied");
  });
});

describe("SessionChangesModal PRO-627 multi-repo, scopes, staging, commit, and file search", () => {
  function makeFullWorkspaceMock(options: { singleRepo?: boolean; largeFileBytes?: number } = {}) {
    const calls: Array<{ kind: "call" | "mutate"; method: string; params: Record<string, unknown> }> = [];
    const stagedSet = new Set<string>(["src/staged.ts"]);
    const unstagedSet = new Set<string>(["src/unstaged.ts"]);

    const repos = options.singleRepo
      ? [{ repo: ".", branch: "feat/mobile-parity", head: "a8f31c200", remote: "origin", defaultBranch: "main" }]
      : [
          { repo: "mobile", branch: "feat/mobile-parity", head: "a8f31c200", remote: "origin", defaultBranch: "main" },
          { repo: "packages/portable", branch: "main", head: "b7c201900", remote: "origin", defaultBranch: "main" },
        ];

    const dispatch = async (kind: "call" | "mutate", method: string, params: Record<string, unknown> = {}) => {
      calls.push({ kind, method, params });

      if (method === "git.repositories") {
        return { repositories: repos };
      }
      if (method === "git.status") {
        const files = [
          ...[...stagedSet].map((path) => ({ path, index: "M", worktree: " " })),
          ...[...unstagedSet].map((path) => ({ path, index: " ", worktree: "M" })),
        ];
        return {
          repository: true,
          repo: params.repo ?? repos[0].repo,
          branch: params.repo === "packages/portable" ? "main" : "feat/mobile-parity",
          head: params.repo === "packages/portable" ? "b7c201900" : "a8f31c200",
          upstream: null,
          ahead: 2,
          behind: 0,
          defaultBranch: "main",
          aheadOfBase: 4,
          dirty: files.length > 0,
          operation: null,
          conflicted: [],
          files,
        };
      }
      if (method === "git.workingChanges") {
        return {
          repo: params.repo ?? repos[0].repo,
          head: "tree-head-1",
          truncated: false,
          files: [
            { path: "src/staged.ts", status: "modified", additions: 14, deletions: 3 },
            { path: "src/unstaged.ts", status: "modified", additions: 8, deletions: 2 },
          ],
        };
      }
      if (method === "git.branchBase") {
        return { aheadOfBase: 4, head: "a8f31c200" };
      }
      if (method === "git.branchDiffSize") {
        return { additions: 442, deletions: 107, head: "a8f31c200" };
      }
      if (method === "git.branches") {
        return {
          repo: params.repo ?? repos[0].repo,
          current: "feat/mobile-parity",
          defaultBranch: "main",
          branches: [
            { name: "main", current: false, remote: false },
            { name: "release/1.2", current: false, remote: false },
            { name: "feat/mobile-parity", current: true, remote: false },
          ],
        };
      }
      if (method === "git.reviewRange") {
        return { target: params.target ?? "main", base: "tree-base-main", head: "tree-head-branch" };
      }
      if (method === "git.changesBetween") {
        return {
          files: [
            { path: "src/branch-feature.ts", status: "added", additions: 120, deletions: 0 },
          ],
          truncated: false,
        };
      }
      if (method === "git.log") {
        return {
          commits: [
            {
              sha: "a8f31c2000000",
              shortSha: "a8f31c2",
              subject: "feat(mobile): add diff scope selector and repo switcher",
              body: "",
              author: "Paresh",
              email: "paresh@terminalx.ai",
              date: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
              parent: "parent1234567",
              tree: "tree-commit-1",
            },
            {
              sha: "parent1234567",
              shortSha: "parent1",
              subject: "chore: bootstrap mobile workspace rpc",
              body: "",
              author: "Alex",
              email: "alex@terminalx.ai",
              date: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
              parent: null,
              tree: "tree-parent-1",
            },
          ],
        };
      }
      if (method === "git.fileContents") {
        return { before: "const v = 1;\n", after: "const v = 2;\n" };
      }
      if (method === "git.stage") {
        for (const p of params.paths as string[]) {
          unstagedSet.delete(p);
          stagedSet.add(p);
        }
        return { repo: params.repo, paths: params.paths };
      }
      if (method === "git.unstage") {
        for (const p of params.paths as string[]) {
          stagedSet.delete(p);
          unstagedSet.add(p);
        }
        return { repo: params.repo, paths: params.paths };
      }
      if (method === "git.commit") {
        stagedSet.clear();
        return { repo: params.repo, commit: "newcommit999", branch: "feat/mobile-parity", author: params.author };
      }
      if (method === "fs.list") {
        return {
          path: params.path ?? "",
          truncated: false,
          entries: [
            { name: "small.ts", path: "small.ts", kind: "file", size: 64, modifiedMs: null },
            { name: "trace-bundle.json", path: "assets/trace-bundle.json", kind: "file", size: options.largeFileBytes ?? 6_710_886, modifiedMs: null },
          ],
        };
      }
      if (method === "fs.stat") {
        if (params.path === "assets/trace-bundle.json") {
          return {
            name: "trace-bundle.json",
            kind: "file",
            size: options.largeFileBytes ?? 6_710_886,
            modifiedMs: null,
          };
        }
        return { name: "small.ts", kind: "file", size: 64, modifiedMs: null };
      }
      if (method === "fs.read") {
        const text = params.path === "assets/trace-bundle.json" ? '{"trace":true}\n' : "export const ok = true;\n";
        return {
          path: params.path,
          size: Buffer.byteLength(text, "utf8"),
          version: "v1",
          offset: 0,
          eof: true,
          etag: "e1",
          binary: false,
          mediaType: null,
          dataB64: Buffer.from(text, "utf8").toString("base64"),
        };
      }
      if (method === "fs.search") {
        return {
          searchId: params.searchId,
          files: 1,
          capped: false,
          cancelled: false,
          hits: [
            {
              path: "modules/tx-live-activities/index.ts",
              line: 84,
              col: 28,
              text: "export async function startLiveActivity(",
              matches: [[27, 39]],
            },
          ],
        };
      }
      if (method === "fs.cancel") {
        return { cancelled: true };
      }
      throw new Error(`Unexpected method ${method}`);
    };

    const client = {
      call: (method: string, params?: Record<string, unknown>) => dispatch("call", method, params),
      mutate: (method: string, params?: Record<string, unknown>) => dispatch("mutate", method, params),
    } as unknown as WorkspaceRpcClient;

    return { client, calls };
  }

  it("shows multi-repo switcher (>1 repo), Driver staging controls, and completes local commit flow", async () => {
    const { client, calls } = makeFullWorkspaceMock();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feat/mobile-parity"
          client={client}
          deviceScope="driver"
          canDrive
          defaultAuthor={{ name: "Paresh", email: "paresh@terminalx.ai" }}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("STAGED CHANGES");
      expect(container.textContent).toContain("UNSTAGED CHANGES");
      expect(container.textContent).toContain("2 repos");
      expect(container.textContent).toContain("1 file staged");
    });

    // Stage an unstaged file
    const stageBtn = button("Stage unstaged.ts");
    expect(stageBtn).toBeDefined();
    await act(async () => stageBtn!.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.kind === "mutate" && c.method === "git.stage")).toBe(true);
      expect(container.textContent).toContain("2 files staged");
    });

    // Switch repositories using the multi-repo pill
    await act(async () => button("Switch repository, current mobile/")!.click());
    expect(button("Select repository packages/portable/")).toBeDefined();
    await act(async () => button("Select repository packages/portable/")!.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === "git.status" && c.params.repo === "packages/portable")).toBe(true);
    });

    // Open Commit sheet
    await act(async () => button("Open commit sheet")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Commit staged changes");
    });

    // Empty summary triggers pre-commit validation without hitting git.commit
    await act(async () => button("Commit 2 files")!.click());
    expect(container.textContent).toContain("Enter a commit message.");
    expect(calls.filter((c) => c.method === "git.commit")).toHaveLength(0);

    // Fill summary & description and commit
    const summaryInput = inputByLabel("Commit summary")!;
    await setInputValue(summaryInput, "feat(mobile): wire git staging & commit");
    await act(async () => button("Commit 2 files")!.click());

    await vi.waitFor(() => {
      expect(calls.some((c) => c.kind === "mutate" && c.method === "git.commit")).toBe(true);
    });
    const commitCall = calls.find((c) => c.method === "git.commit")!;
    expect(commitCall.params).toMatchObject({
      message: "feat(mobile): wire git staging & commit",
      author: { name: "Paresh", email: "paresh@terminalx.ai" },
      staged: true,
    });
  });

  it("hides Stage/Unstage & Commit controls on Viewer scope and Cloud read-only mode, and hides repo pill on single repo", async () => {
    const { client, calls } = makeFullWorkspaceMock({ singleRepo: true });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="cloud-demo"
          client={client}
          deviceScope="viewer"
          canDrive={false}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("staged.ts");
      expect(container.textContent).toContain("unstaged.ts");
    });

    // Repo switcher hidden for single repo
    expect(container.textContent).not.toContain("repos");
    // All write controls hidden for Viewer / Cloud
    expect(button("Stage unstaged.ts")).toBeUndefined();
    expect(button("Unstage staged.ts")).toBeUndefined();
    expect(button("Stage all")).toBeUndefined();
    expect(button("Unstage all")).toBeUndefined();
    expect(button("Open commit sheet")).toBeUndefined();
    expect(calls.filter((c) => c.kind === "mutate")).toHaveLength(0);
  });

  it("switches between Branch vs base and Commits scopes and inspects commit diffs", async () => {
    const { client, calls } = makeFullWorkspaceMock();

    await act(async () => {
      root.render(
        <SessionChangesModal visible title="demo" client={client} deviceScope="viewer" onClose={vi.fn()} />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Working changes");
    });

    // Switch to Branch vs base
    await act(async () => button("Branch vs base")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("4 commits ahead of main");
      expect(container.textContent).toContain("branch-feature.ts");
    });
    expect(calls.some((c) => c.method === "git.reviewRange")).toBe(true);
    expect(calls.some((c) => c.method === "git.changesBetween")).toBe(true);

    // Switch to Commits
    await act(async () => button("Commits")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("a8f31c2");
      expect(container.textContent).toContain("feat(mobile): add diff scope selector and repo switcher");
    });

    // Expand commit card to fetch changed files
    await act(async () =>
      button("Commit a8f31c2 feat(mobile): add diff scope selector and repo switcher")!.click(),
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("src/branch-feature.ts");
      expect(button("Inspect commit diff a8f31c2")).toBeDefined();
    });

    // Inspect commit diff
    await act(async () => button("Inspect commit diff a8f31c2")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("const v = 2;");
      expect(button("Back to commits")).toBeDefined();
    });
  });

  it("supports Files tab fs.search with case/whole-word toggles and fs.stat >512 KB large-file warning", async () => {
    const { client, calls } = makeFullWorkspaceMock();

    await act(async () => {
      root.render(
        <SessionChangesModal visible title="demo" client={client} initialTab="files" onClose={vi.fn()} />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Open file assets/trace-bundle.json")).toBeDefined();
    });

    // Tapping >512 KB file shows Large file warning WITHOUT calling fs.read
    await act(async () => button("Open file assets/trace-bundle.json")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Large file warning");
      expect(container.textContent).toContain("6.4 MB");
    });
    expect(calls.some((c) => c.method === "fs.stat" && c.params.path === "assets/trace-bundle.json")).toBe(true);
    expect(calls.some((c) => c.method === "fs.read" && c.params.path === "assets/trace-bundle.json")).toBe(false);

    // Cancel dismisses warning without reading
    await act(async () => button("Cancel opening large file")!.click());
    expect(container.textContent).not.toContain("Large file warning");
    expect(calls.some((c) => c.method === "fs.read")).toBe(false);

    // Tap again and click Load anyway -> calls fs.read and opens CodeView
    await act(async () => button("Open file assets/trace-bundle.json")!.click());
    await vi.waitFor(() => {
      expect(button("Load anyway (6.4 MB)")).toBeDefined();
    });
    await act(async () => button("Load anyway (6.4 MB)")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain('{"trace":true}');
    });

    // Return to Files list and test fs.search with Case sensitive & Whole word toggles
    await act(async () => button("Back to files")!.click());
    await vi.waitFor(() => {
      expect(inputByLabel("Search workspace files")).not.toBeNull();
    });

    await act(async () => button("Case sensitive")!.click());
    await act(async () => button("Whole word")!.click());
    await setInputValue(inputByLabel("Search workspace files")!, "LiveActivity");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("1 match in 1 file");
      expect(container.textContent).toContain("modules/tx-live-activities/index.ts");
    });

    const searchCall = calls.find((c) => c.method === "fs.search");
    expect(searchCall?.params).toMatchObject({
      query: "LiveActivity",
      caseSensitive: true,
      wholeWord: true,
    });

    // Clearing search returns to directory listing
    await act(async () => button("Clear search")!.click());
    await vi.waitFor(() => {
      expect(button("Open file small.ts")).toBeDefined();
    });
  });

  it("cancels in-flight fs.search via fs.cancel and blocks files exceeding the 32 MiB hard read limit", async () => {
    const cancelCalls: string[] = [];
    const deferred: { resolve?: (value: unknown) => void } = {};
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "git.repositories") return { repositories: [{ repo: "." }] };
      if (method === "git.workingChanges") return { head: "HEAD", truncated: false, files: [] };
      if (method === "fs.list") {
        return {
          path: "",
          truncated: false,
          entries: [{ name: "huge.bin", path: "huge.bin", kind: "file", size: 40 * 1024 * 1024, modifiedMs: null }],
        };
      }
      if (method === "fs.stat") {
        return { name: "huge.bin", kind: "file", size: 40 * 1024 * 1024, modifiedMs: null };
      }
      if (method === "fs.search") {
        return new Promise((resolve) => {
          deferred.resolve = resolve;
        });
      }
      if (method === "fs.cancel") {
        cancelCalls.push(String(params?.searchId ?? ""));
        return { cancelled: true };
      }
      throw new Error(`Unexpected ${method}`);
    });
    const client = { call, mutate: vi.fn() } as unknown as WorkspaceRpcClient;

    await act(async () => {
      root.render(
        <SessionChangesModal visible title="demo" client={client} initialTab="files" onClose={vi.fn()} />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Open file huge.bin")).toBeDefined();
    });

    // Tapping a 40 MB file shows hard limit warning with NO "Load anyway" button
    await act(async () => button("Open file huge.bin")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("File exceeds read limit");
    });
    expect(container.textContent).not.toContain("Load anyway");
    expect(call).not.toHaveBeenCalledWith("fs.read", expect.anything());

    // Start an in-flight search, then click Clear search -> sends fs.cancel automatically
    await setInputValue(inputByLabel("Search workspace files")!, "pendingQuery");
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith("fs.search", expect.objectContaining({ query: "pendingQuery" }));
    });
    await act(async () => button("Clear search")!.click());
    await vi.waitFor(() => {
      expect(cancelCalls.length).toBeGreaterThanOrEqual(1);
    });
    deferred.resolve?.({ hits: [], files: 0, capped: false, cancelled: true });
  });
});
