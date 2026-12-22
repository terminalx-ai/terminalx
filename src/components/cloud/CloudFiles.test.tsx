// @vitest-environment jsdom
import { StrictMode } from "react";
import { revealInFileManager } from "@/lib/platform";
import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcClient, type WorkspaceConnectionState, type WorkspaceTransport } from "@terminalx/portable/workspace";
import { WorkspaceRpcClient as UnifiedWorkspaceRpcClient } from "@/lib/unifiedWorkspace";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FileTreeView } from "@/components/files/FileTreeView";
import { closeAllEditors, getEditors } from "@/lib/editors";
import type { TextSearch } from "@/lib/api";
import { cloudFileSource, fileSourceFor, StaleRequestError, type FileSource, type SourceEntry } from "@/lib/workspaceFiles";
import { CloudFilesView, CloudSearch, cloudRoot } from "./CloudFiles";
import { WorkspacePlaceProvider } from "./workspacePlace";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

vi.mock("@/lib/api", () => ({ fs: { listDir: vi.fn() }, api: {} }));
vi.mock("@/lib/changes", () => ({ useWorkingChanges: () => ({ files: [], loading: false, head: null }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn(async () => true), chooseInApp: vi.fn(async () => "action") }));
vi.mock("@/components/editor/EditorSplit", () => ({ EditorSplit: () => <div data-testid="editor-split-stub" /> }));

const KEY = "cloud:org-1:ws-1";
const ROOT = `cloud://${KEY}`;

function fakeSource(overrides: Partial<FileSource> = {}): FileSource & { emit(paths: string[] | null): void } {
  const listeners = new Set<(paths: string[] | null) => void>();
  return {
    key: KEY,
    kind: "cloud",
    readOnly: false,
    listDir: async () => [],
    readText: async () => ({ content: "", size: 0, binary: false, truncated: false, version: "v" }),
    writeText: async () => ({ version: "v" }),
    stat: async () => ({ version: "v" }),
    watch: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (paths) => {
      for (const listener of listeners) listener(paths);
    },
    ...overrides,
  };
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  cleanup();
  await closeAllEditors(KEY);
});

describe("the file tree on a cloud workspace", () => {
  it("lists through the source, shows escaping links without following them, and follows changes", async () => {
    let listing: SourceEntry[] = [
      { name: "src", path: "src", isDir: true },
      { name: "escape", path: "escape", isDir: false, symlink: true, escapes: true },
      { name: "README.md", path: "README.md", isDir: false },
    ];
    const listDir = vi.fn(async (rel: string) => (rel === "" ? listing : []));
    const source = fakeSource({
      listDir,
      changes: async () => [{ path: "README.md", status: "modified" }],
    });
    render(<FileTreeView sessionId={KEY} root={ROOT} rootName="ws-1" active source={source} />);
    await screen.findByText("README.md");
    expect(screen.getByText("link outside")).toBeTruthy();
    await screen.findByText("M");

    fireEvent.click(screen.getByText("escape"));
    expect(getEditors().editors).toHaveLength(0);
    fireEvent.click(screen.getByText("README.md"));
    expect(getEditors().editors[0]).toMatchObject({ rel: "README.md", source: KEY, root: ROOT });

    // A local-only action is not offered for a remote file.
    fireEvent.contextMenu(screen.getByText("README.md"));
    await screen.findByRole("menuitem", { name: "Copy relative path" });
    expect(screen.queryByRole("menuitem", { name: revealInFileManager })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Copy path" })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    // An agent adds a file: the root is listed again.
    listing = [...listing, { name: "NEW.md", path: "NEW.md", isDir: false }];
    act(() => source.emit(["NEW.md"]));
    await screen.findByText("NEW.md", {}, { timeout: 3000 });
  });

  it("catches up on changes made while it was hidden", async () => {
    let listing: SourceEntry[] = [{ name: "a.txt", path: "a.txt", isDir: false }];
    const source = fakeSource({ listDir: async () => listing });
    const view = (active: boolean) => <FileTreeView sessionId={KEY} root={ROOT} rootName="ws-1" active={active} source={source} />;
    const { rerender } = render(view(true));
    await screen.findByText("a.txt");
    rerender(view(false));
    listing = [...listing, { name: "b.txt", path: "b.txt", isDir: false }];
    // Missed: the hidden tree does not listen.
    act(() => source.emit(["b.txt"]));
    rerender(view(true));
    await screen.findByText("b.txt");
  });
});

describe("search on a cloud workspace", () => {
  it("cancels the previous query and only ever shows the latest answer", async () => {
    const signals: AbortSignal[] = [];
    const answers: ((result: TextSearch) => void)[] = [];
    const source = fakeSource({
      search: (_query, signal) => {
        signals.push(signal);
        return new Promise<TextSearch>((resolve) => answers.push(resolve));
      },
    });
    render(
      <TooltipProvider>
        <CloudSearch source={source} sessionId={KEY} root={ROOT} active />
      </TooltipProvider>,
    );
    const input = screen.getByLabelText("Search the workspace");
    fireEvent.change(input, { target: { value: "old" } });
    await waitFor(() => expect(signals).toHaveLength(1));
    fireEvent.change(input, { target: { value: "new" } });
    expect(signals[0]!.aborted).toBe(true);
    await waitFor(() => expect(signals).toHaveLength(2));

    // The stale answer arrives late and is ignored.
    answers[0]!({ hits: [{ path: "stale.ts", line: 1, col: 0, text: "old", matches: [[0, 3]] }], files: 1, capped: false });
    answers[1]!({ hits: [{ path: "fresh.ts", line: 4, col: 2, text: "  new", matches: [[2, 5]] }], files: 1, capped: true });
    await screen.findByText("fresh.ts");
    expect(screen.queryByText("stale.ts")).toBeNull();
    expect(screen.getByText(/1\+ results in 1 files/)).toBeTruthy();

    fireEvent.click(await screen.findByText((_, element) => element?.tagName === "SPAN" && element.textContent === "  new"));
    expect(getEditors().editors[0]).toMatchObject({ rel: "fresh.ts", source: KEY, jump: { line: 4, col: 2 } });
  });

  it("supports whole-word toggle, highlights matches with mark, and persists results when hidden and re-shown", async () => {
    const search = vi.fn(async () => ({
      hits: [{ path: "app.ts", line: 10, col: 4, text: "let foo = 1", matches: [[4, 7]] as [number, number][] }],
      files: 1,
      capped: false,
    }));
    const source = fakeSource({ search });
    const { rerender } = render(
      <TooltipProvider>
        <CloudSearch source={source} sessionId={KEY} root={ROOT} active />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Match whole word" }));
    fireEvent.change(screen.getByLabelText("Search the workspace"), { target: { value: "foo" } });
    await waitFor(() => expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: "foo", wholeWord: true }), expect.any(AbortSignal)));
    const mark = await screen.findByText("foo", { selector: "mark" });
    expect(mark.textContent).toBe("foo");

    // Switching away to Files tab and back must keep existing results without re-running search.
    rerender(
      <TooltipProvider>
        <CloudSearch source={source} sessionId={KEY} root={ROOT} active={false} />
      </TooltipProvider>,
    );
    rerender(
      <TooltipProvider>
        <CloudSearch source={source} sessionId={KEY} root={ROOT} active />
      </TooltipProvider>,
    );
    expect(screen.getByText("app.ts")).toBeTruthy();
    expect(search).toHaveBeenCalledTimes(1);
  });
});

describe("cloud file mutations and copy shortcut", () => {
  it("exposes delete, rename, and mkdir on cloudFileSource and wires them in FileTreeView", async () => {
    const mutate = vi.fn(async () => ({}));
    const client = { call: vi.fn(async () => ({})), mutate, watchFiles: vi.fn(async () => () => {}) };
    const cloudSrc = cloudFileSource(KEY, client as never, false);
    await cloudSrc.mkdir!("src/new");
    await cloudSrc.rename!("a.txt", "b.txt");
    await cloudSrc.delete!("b.txt");
    expect(mutate).toHaveBeenCalledWith("fs.mkdir", { path: "src/new" });
    expect(mutate).toHaveBeenCalledWith("fs.rename", { from: "a.txt", to: "b.txt" });
    expect(mutate).toHaveBeenCalledWith("fs.delete", { path: "b.txt" });

    const del = vi.fn(async () => {});
    const ren = vi.fn(async () => {});
    const mk = vi.fn(async () => {});
    const source = fakeSource({
      listDir: async () => [{ name: "README.md", path: "README.md", isDir: false }],
      delete: del,
      rename: ren,
      mkdir: mk,
    });
    render(<FileTreeView sessionId={KEY} root={ROOT} rootName="ws-1" active source={source} />);
    await screen.findByText("README.md");
    fireEvent.contextMenu(screen.getByText("README.md"));
    expect(await screen.findByRole("menuitem", { name: "New folder" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("README.md"));
  });
});

describe("a cloud file source", () => {
  it("drops answers still on their way once its workspace closes, and cancels its searches", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    let release: (value: unknown) => void = () => {};
    const client = {
      call: vi.fn((method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "fs.list") return new Promise((resolve) => (release = resolve));
        if (method === "fs.search") return new Promise(() => {});
        return Promise.resolve({});
      }),
      watchFiles: vi.fn(async () => () => {}),
    };
    const source = cloudFileSource(KEY, client as never, false);
    const listing = source.listDir("");
    const search = source.search!({ query: "x", regex: false, caseSensitive: false }, new AbortController().signal);
    source.dispose();
    release({ path: "", entries: [], truncated: false });
    await expect(listing).rejects.toBeInstanceOf(StaleRequestError);
    await expect(search).rejects.toBeInstanceOf(StaleRequestError);
    const searchId = calls.find((call) => call.method === "fs.search")!.params.searchId;
    expect(calls).toContainEqual({ method: "fs.cancel", params: { searchId } });
  });

  it("refuses paths that leave the workspace before sending them", async () => {
    const client = { call: vi.fn(async () => ({})), watchFiles: vi.fn() };
    const source = cloudFileSource(KEY, client as never, false);
    await expect(source.readText("../../etc/passwd")).rejects.toMatchObject({ code: "path_forbidden" });
    await expect(source.listDir("/Users")).rejects.toMatchObject({ code: "path_forbidden" });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("maps Git status for the tree's badges and hides .git", async () => {
    const client = {
      call: vi.fn(async (method: string) =>
        method === "git.status"
          ? {
              repository: true,
              files: [
                { path: "new.txt", index: "?", worktree: "?" },
                { path: "edited.rs", index: " ", worktree: "M" },
                { path: "gone.rs", index: "D", worktree: " " },
                { path: "moved.rs", index: "R", worktree: " ", from: "old.rs" },
              ],
            }
          : {
              path: "",
              truncated: false,
              entries: [
                { name: ".git", path: ".git", kind: "directory", size: 0, modifiedMs: 1 },
                { name: "b.txt", path: "b.txt", kind: "file", size: 1, modifiedMs: 1 },
                { name: "A", path: "A", kind: "directory", size: 0, modifiedMs: 1 },
              ],
            },
      ),
      watchFiles: vi.fn(),
    };
    const source = cloudFileSource(KEY, client as never, false);
    expect(await source.changes!()).toEqual([
      { path: "new.txt", status: "added" },
      { path: "edited.rs", status: "modified" },
      { path: "gone.rs", status: "deleted" },
      { path: "moved.rs", status: "renamed" },
    ]);
    expect((await source.listDir("")).map((entry) => entry.name)).toEqual(["A", "b.txt"]);
  });
});

function makeRpcClient(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const messages = new Set<(message: unknown) => void>();
  const states = new Set<(state: WorkspaceConnectionState) => void>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const transport: WorkspaceTransport = {
    send(frame) {
      const params = (frame.params ?? {}) as Record<string, unknown>;
      calls.push({ method: frame.method, params });
      queueMicrotask(() => {
        try {
          const result = answer(frame.method, params);
          for (const listener of messages) listener({ id: frame.id, ok: true, result });
        } catch (error) {
          const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "internal";
          for (const listener of messages) listener({ id: frame.id, ok: false, error: { code, message: code } });
        }
      });
      return true;
    },
    onMessage: (listener) => (messages.add(listener), () => messages.delete(listener)),
    onState: (listener) => (states.add(listener), () => states.delete(listener)),
    close() {},
  };
  const rpc = new WorkspaceRpcClient(transport);
  const setState = (state: WorkspaceConnectionState) => {
    for (const listener of states) listener(state);
  };
  return { rpc, calls, setState };
}

describe("CloudFilesView on a paired remote machine", () => {
  const MACHINE_KEY = "machine:ssh-vm-1";
  const CONNECTED: WorkspaceConnectionState = {
    state: "connected",
    runtimeGeneration: 1,
    runtimeEpoch: "e1",
    runtimeVersion: "0.2.52",
    capabilities: ["fs/1", "git/1", "machine/1"],
    authority: "manage",
    link: 1,
  };

  afterEach(async () => {
    await closeAllEditors(MACHINE_KEY);
  });

  it("lists and opens remote project files under React.StrictMode with a forProject client", async () => {
    const { rpc, calls, setState } = makeRpcClient((method, params) => {
      if (method === "fs.list") {
        if (params.projectId !== "proj-1") throw { code: "invalid_params" };
        return {
          path: "",
          truncated: false,
          entries: [
            { name: "src", path: "src", kind: "directory", size: 0, modifiedMs: 1 },
            { name: "README.md", path: "README.md", kind: "file", size: 12, modifiedMs: 1 },
          ],
        };
      }
      if (method === "fs.read") {
        return { path: params.path, size: 12, version: "v1", offset: 0, eof: true, etag: "e1", binary: false, text: "# cloud-demo" };
      }
      if (method === "fs.watch") return { subscriptionId: "sub-1" };
      if (method === "git.status") return { repository: true, files: [] };
      return {};
    });
    setState(CONNECTED);
    const projectClient = rpc.forProject("proj-1");

    render(
      <StrictMode>
        <TooltipProvider>
          <WorkspacePlaceProvider value={{ name: "Ubuntu-base", status: "Connected", label: "Connected" }}>
            <CloudFilesView workspaceKey={MACHINE_KEY} name="Ubuntu-base" client={projectClient} state={CONNECTED} active />
          </WorkspacePlaceProvider>
        </TooltipProvider>
      </StrictMode>,
    );

    await screen.findByText("README.md");
    expect(screen.getByText("src")).toBeTruthy();
    expect(calls.some((call) => call.method === "fs.list" && call.params.projectId === "proj-1" && call.params.path === "")).toBe(true);

    // Clicking a remote file opens it in the editor and the registered file source is live (not disposed).
    fireEvent.click(screen.getByText("README.md"));
    expect(getEditors().editors[0]).toMatchObject({ rel: "README.md", source: MACHINE_KEY, root: cloudRoot(MACHINE_KEY) });
    const registered = fileSourceFor(MACHINE_KEY, cloudRoot(MACHINE_KEY));
    expect(registered).not.toBeNull();
    expect((await registered!.readText("README.md")).content).toBe("# cloud-demo");
  });

  it("loads once the machine transitions from connecting to connected and reloads when client swaps to forProject", async () => {
    const { rpc, calls, setState } = makeRpcClient((method, params) => {
      if (method === "fs.list") {
        if (params.projectId === "proj-a") {
          return {
            path: "",
            truncated: false,
            entries: [{ name: "alpha.ts", path: "alpha.ts", kind: "file", size: 5, modifiedMs: 1 }],
          };
        }
        if (params.projectId === "proj-b") {
          return {
            path: "",
            truncated: false,
            entries: [{ name: "beta.ts", path: "beta.ts", kind: "file", size: 5, modifiedMs: 1 }],
          };
        }
        throw { code: "project_required" };
      }
      if (method === "fs.watch") return { subscriptionId: "sub-2" };
      if (method === "git.status") return { repository: true, files: [] };
      return {};
    });

    const connecting: WorkspaceConnectionState = { state: "connecting", attempt: 1 };
    const participateConnected: WorkspaceConnectionState = { ...CONNECTED, authority: "participate" };

    const { rerender } = render(
      <TooltipProvider>
        <WorkspacePlaceProvider value={{ name: "Ubuntu-base", status: "Connecting", label: "Connecting" }}>
          <CloudFilesView workspaceKey={MACHINE_KEY} name="Ubuntu-base" client={rpc} state={connecting} active />
        </WorkspacePlaceProvider>
      </TooltipProvider>,
    );

    // While disconnected, no fs.list call is attempted.
    expect(calls.filter((call) => call.method === "fs.list")).toHaveLength(0);

    // Transition to connected (even read-only/participate) with project-scoped client -> lists files.
    setState(participateConnected);
    rerender(
      <TooltipProvider>
        <WorkspacePlaceProvider value={{ name: "Ubuntu-base", status: "Connected", label: "Connected" }}>
          <CloudFilesView workspaceKey={MACHINE_KEY} name="Ubuntu-base" client={rpc.forProject("proj-a")} state={participateConnected} active />
        </WorkspacePlaceProvider>
      </TooltipProvider>,
    );
    await screen.findByText("alpha.ts");

    // Swapping client to another project reloads the tree cleanly without stale entries.
    rerender(
      <TooltipProvider>
        <WorkspacePlaceProvider value={{ name: "Ubuntu-base", status: "Connected", label: "Connected" }}>
          <CloudFilesView workspaceKey={MACHINE_KEY} name="Ubuntu-base" client={rpc.forProject("proj-b")} state={CONNECTED} active />
        </WorkspacePlaceProvider>
      </TooltipProvider>,
    );
    await screen.findByText("beta.ts");
    expect(screen.queryByText("alpha.ts")).toBeNull();
  });

  it("routes CloudFilesView RPC traffic through unifiedClient.request when unifiedClient is provided", async () => {
    const { rpc, calls } = makeRpcClient(() => {
      throw new Error("raw legacy rpc should not be called directly when unifiedClient handles requests");
    });
    const unifiedCalls: string[] = [];
    const unifiedClient = new UnifiedWorkspaceRpcClient({
      target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-unified-files" },
      async request<TResult = unknown>(method: string) {
        unifiedCalls.push(method);
        if (method === "fs.list") {
          return {
            path: "",
            truncated: false,
            entries: [{ name: "unified.ts", path: "unified.ts", kind: "file", size: 12, modifiedMs: 1 }],
          } as TResult;
        }
        if (method === "fs.watch") return { subscriptionId: "sub-u" } as TResult;
        if (method === "git.workingChanges" || method === "git.status") {
          return { repository: true, files: [] } as TResult;
        }
        return {} as TResult;
      },
      subscribe: () => () => {},
    });

    render(
      <TooltipProvider>
        <CloudFilesView
          workspaceKey="cloud:org-1:ws-unified-files"
          name="ws-unified-files"
          client={rpc}
          unifiedClient={unifiedClient}
          state={CONNECTED}
          active
        />
      </TooltipProvider>,
    );

    await screen.findByText("unified.ts");
    expect(screen.getByTestId("cloud-files").getAttribute("data-unified-bridge")).toBe("active");
    expect(unifiedCalls).toContain("fs.list");
    expect(calls).toHaveLength(0);
    await unifiedClient.close();
  });
});
