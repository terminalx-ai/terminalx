import { describe, expect, it, vi } from "vitest";
import { WorkspaceRpcClient, type WorkspaceConnectionState, type WorkspaceTransport } from "@terminalx/portable/workspace";

const localFs = vi.hoisted(() => ({ writeText: vi.fn(async () => 2), createText: vi.fn(async () => 1) }));
vi.mock("@/lib/api", () => ({ fs: localFs, api: {} }));

const { cloudFileSource, isConflict, localFileSource, registerFileSource, saveBase, StaleRequestError } = await import("./workspaceFiles");

describe("localFileSource.writeText", () => {
  it("creates exclusively when the base says the file must not exist, and overwrites otherwise", async () => {
    const source = localFileSource("/repos/alpha");
    expect(await source.writeText("docs/new.md", "", null)).toEqual({ version: "1" });
    expect(localFs.createText).toHaveBeenCalledWith("/repos/alpha/docs/new.md", "");
    expect(localFs.writeText).not.toHaveBeenCalled();
    expect(await source.writeText("docs/new.md", "text", undefined)).toEqual({ version: "2" });
    expect(localFs.writeText).toHaveBeenCalledWith("/repos/alpha/docs/new.md", "text");
  });

  it("saves over the version it was read at only, and reports another one as a conflict", async () => {
    const source = localFileSource("/repos/alpha");
    localFs.writeText.mockClear();
    expect(saveBase(source, { version: "7" })).toBe("7");
    expect(await source.writeText("a.ts", "mine", "7")).toEqual({ version: "2" });
    expect(localFs.writeText).toHaveBeenCalledWith("/repos/alpha/a.ts", "mine", 7);
    localFs.writeText.mockRejectedValueOnce("The file changed on disk since it was read, so it was not saved.");
    expect(isConflict(await source.writeText("a.ts", "mine", "7").catch((e: unknown) => e))).toBe(true);
    localFs.writeText.mockRejectedValueOnce("The disk is full");
    expect(isConflict(await source.writeText("a.ts", "mine", "7").catch((e: unknown) => e))).toBe(false);
  });
});

const connected: WorkspaceConnectionState = {
  state: "connected",
  runtimeGeneration: 1,
  runtimeEpoch: "e1",
  runtimeVersion: "0.3.0",
  capabilities: ["fs/1", "git/1"],
  authority: "manage",
};

/** A runtime answering `git.*` from `answer`; a thrown `{ code }` is a refusal. */
function client(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const messages = new Set<(message: unknown) => void>();
  const states = new Set<(state: WorkspaceConnectionState) => void>();
  const transport: WorkspaceTransport = {
    send(frame) {
      queueMicrotask(() => {
        try {
          const result = answer(frame.method, (frame.params ?? {}) as Record<string, unknown>);
          for (const listener of messages) listener({ id: frame.id, ok: true, result });
        } catch (error) {
          for (const listener of messages) listener({ id: frame.id, ok: false, error: { code: (error as { code: string }).code, message: "refused" } });
        }
      });
      return true;
    },
    onMessage: (listener) => (messages.add(listener), () => messages.delete(listener)),
    onState: (listener) => (states.add(listener), () => states.delete(listener)),
    close() {},
  };
  const rpc = new WorkspaceRpcClient(transport);
  for (const listener of states) listener(connected);
  return rpc;
}

const file = (path: string) => ({ path, index: " ", worktree: "M" });

describe("Git badges of a cloud workspace's file tree", () => {
  it("puts a lone clone's paths under its directory", async () => {
    const source = cloudFileSource("cloud:o:w", client(() => ({ repository: true, repo: "app", files: [file("src/main.ts")] })), false);
    expect(await source.changes!()).toEqual([{ path: "app/src/main.ts", status: "modified" }]);
  });

  it("reads each of several repositories under its own directory", async () => {
    const source = cloudFileSource(
      "cloud:o:w",
      client((method, params) => {
        if (method === "git.repositories") return { repositories: [{ repo: "app" }, { repo: "libs/core" }] };
        if (!params.repo) throw { code: "ambiguous_repository" };
        return { repository: true, repo: params.repo, files: [file("a.ts")] };
      }),
      false,
    );
    expect(await source.changes!()).toEqual([
      { path: "app/a.ts", status: "modified" },
      { path: "libs/core/a.ts", status: "modified" },
    ]);
  });
});

describe("a machine session's files, rooted at its worktree (PRO-347)", () => {
  it.each([
    ["src", ".", "src", ["."]],
    ["trees/topic/src", "trees/topic", "src", [".", "trees", "trees/topic", "trees/topic/src-sibling"]],
    ["/outside/topic/src", "/outside/topic", "src", [".", "/outside/topic"]],
  ] as const)("scopes change badges for %s to its containing repository", async (base, repo, prefix, repositories) => {
    const source = cloudFileSource(
      `machine:m:p/${base}`,
      client((method, params) => {
        if (method === "git.repositories") return { repositories: repositories.map((name) => ({ repo: name })) };
        expect(method).toBe("git.status");
        expect(params).toEqual({ repo });
        return { repository: true, repo, files: [file(`${prefix}/nested/main.ts`), file(`${prefix}-sibling/other.ts`), file("outside.ts")] };
      }),
      false,
      base,
    );
    expect(await source.changes!()).toEqual([{ path: "nested/main.ts", status: "modified" }]);
  });

  it("includes nested worktrees' badges when Files is rooted at their parent folder", async () => {
    const root = ".raccoon/worktrees";
    const requested: unknown[] = [];
    const source = cloudFileSource(
      `machine:m:p/${root}`,
      client((method, params) => {
        if (method === "git.repositories") {
          return { repositories: [".", `${root}/topic`, `${root}/removed`, `${root}-other/topic`].map((repo) => ({ repo })) };
        }
        requested.push(params.repo);
        if (params.repo === `${root}/removed`) throw { code: "not_found" };
        return {
          repository: true,
          files: params.repo === "." ? [file(`${root}/notes.txt`), file("README.md")] : [file("src/main.ts")],
        };
      }),
      false,
      root,
    );
    expect(await source.changes!()).toEqual([
      { path: "notes.txt", status: "modified" },
      { path: "topic/src/main.ts", status: "modified" },
    ]);
    expect(requested).toEqual([".", `${root}/topic`, `${root}/removed`]);
  });

  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const source = () =>
    cloudFileSource(
      "machine:m:p/wt/read",
      client((method, params) => {
        asked.push({ method, params });
        if (method === "fs.list") return { path: params.path, entries: [{ name: "src", path: `${params.path}/src`, kind: "directory" }, { name: "x", path: "elsewhere/x", kind: "file" }] };
        if (method === "git.repositories") return { repositories: [{ repo: "." }, { repo: "wt/read" }] };
        if (method === "git.status") return { repository: true, repo: params.repo, files: [file("src/a.ts")] };
        throw { code: "method_not_found" };
      }),
      false,
      "wt/read",
    );

  it("asks the runtime for paths under the worktree and gives back paths relative to it", async () => {
    asked.length = 0;
    const files = source();
    const top = await files.listDir("");
    const below = await files.listDir("src");
    expect(asked.filter((call) => call.method === "fs.list").map((call) => call.params.path)).toEqual(["wt/read", "wt/read/src"]);
    expect(top.find((entry) => entry.name === "src")?.path).toBe("src");
    expect(below.find((entry) => entry.name === "src")?.path).toBe("src/src");
    // One the runtime named outside the worktree is listed by its name only, never by the runtime's path.
    expect(top.find((entry) => entry.name === "x")?.path).toBe("x");
    files.dispose();
  });

  it("reads Git badges from the worktree's own repository, with its paths as they are", async () => {
    asked.length = 0;
    const files = source();
    expect(await files.changes!()).toEqual([{ path: "src/a.ts", status: "modified" }]);
    expect(asked.filter((call) => call.method === "git.status").map((call) => call.params.repo)).toEqual(["wt/read"]);
    files.dispose();
  });
});

describe("a machine session's files in a worktree outside its project (PRO-405)", () => {
  const worktree = "/Users/me/worktrees/read";
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const source = (base = worktree) =>
    cloudFileSource(
      `machine:m:p/${base}`,
      client((method, params) => {
        asked.push({ method, params });
        // The runtime names paths in an outside worktree absolutely, as it lists the worktree.
        if (method === "fs.list") return { path: params.path, entries: [{ name: "src", path: `${params.path}/src`, kind: "directory" }, { name: "x", path: "elsewhere/x", kind: "file" }] };
        if (method === "fs.read") return { path: params.path, size: 2, version: "v1", offset: 0, eof: true, etag: "e1", text: "hi" };
        if (method === "fs.search") return { searchId: params.searchId, hits: [{ path: `${worktree}/src/a.ts`, line: 1, col: 0, text: "hi", matches: [[0, 2]] }, { path: "README.md", line: 1, col: 0, text: "hi", matches: [[0, 2]] }], files: 2, capped: false, cancelled: false };
        if (method === "git.repositories") return { repositories: [{ repo: "." }, { repo: worktree }] };
        if (method === "git.status") return { repository: true, repo: params.repo, files: [file("src/a.ts")] };
        throw { code: "method_not_found" };
      }),
      false,
      base,
    );

  it("asks for the worktree's absolute paths and gives back paths relative to it", async () => {
    asked.length = 0;
    const files = source();
    const top = await files.listDir("");
    await files.listDir("src");
    expect(asked.filter((call) => call.method === "fs.list").map((call) => call.params.path)).toEqual([worktree, `${worktree}/src`]);
    expect(top.map((entry) => entry.path)).toEqual(["src", "x"]);
    expect((await files.readText("src/a.ts")).content).toBe("hi");
    expect(asked.find((call) => call.method === "fs.read")?.params.path).toBe(`${worktree}/src/a.ts`);
    // Nothing relative to the worktree may climb out of it.
    await expect(files.readText("../other/a.ts")).rejects.toThrow();
    files.dispose();
  });

  it("searches the worktree only and reads its Git badges from its own repository", async () => {
    asked.length = 0;
    const files = source();
    const found = await files.search!({ query: "hi", regex: false, caseSensitive: false, wholeWord: false }, new AbortController().signal);
    expect(asked.find((call) => call.method === "fs.search")?.params.path).toBe(worktree);
    expect(found.hits.map((hit) => hit.path)).toEqual(["src/a.ts"]);
    expect(await files.changes!()).toEqual([{ path: "src/a.ts", status: "modified" }]);
    expect(asked.filter((call) => call.method === "git.status").map((call) => call.params.repo)).toEqual([worktree]);
    files.dispose();
  });

  it("preserves literal backslashes in the absolute checkout and its file names", async () => {
    asked.length = 0;
    const base = "/Users/me/worktrees/team\\read";
    const files = source(base);
    await files.listDir("");
    await files.readText("src/file\\name.ts");
    expect(asked.find((call) => call.method === "fs.list")?.params.path).toBe(base);
    expect(asked.find((call) => call.method === "fs.read")?.params.path).toBe(`${base}/src/file\\name.ts`);
    files.dispose();
  });
});

describe("a machine session's files in a checkout whose name holds a backslash (#1263)", () => {
  // A Unix machine: `/` is the only separator, so these are two different directories.
  const checkout = "wt/team\\read";
  const sibling = "wt/team/read";
  const disk: Record<string, string> = {
    [`${checkout}/src/file\\name.ts`]: "intended",
    [`${sibling}/src/file/name.ts`]: "sibling",
    [`${sibling}/src/file\\name.ts`]: "sibling",
  };
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const machine = () =>
    client((method, params) => {
      asked.push({ method, params });
      const path = params.path as string;
      if (method === "fs.list") {
        const names = new Set(Object.keys(disk).flatMap((file) => (file.startsWith(`${path}/`) ? [file.slice(path.length + 1).split("/")[0]] : [])));
        if (!names.size) throw { code: "not_found" };
        return { path, entries: [...names].map((name) => ({ name, path: `${path}/${name}`, kind: disk[`${path}/${name}`] === undefined ? "directory" : "file", size: 0, modifiedMs: null })), truncated: false };
      }
      if (method === "fs.read") {
        if (disk[path] === undefined) throw { code: "not_found" };
        return { path, size: disk[path].length, version: "v1", offset: 0, eof: true, etag: `etag-${disk[path]}`, binary: false, text: disk[path] };
      }
      if (method === "fs.stat") {
        if (disk[path] === undefined) throw { code: "not_found" };
        return { name: path.split("/").pop(), kind: "file", size: disk[path].length, modifiedMs: 1, version: "v1", etag: `etag-${disk[path]}` };
      }
      if (method === "fs.write") {
        disk[path] = params.text as string;
        return { path, etag: "etag-new", size: disk[path].length, version: "v2" };
      }
      if (method === "fs.search") {
        const hits = Object.entries(disk)
          .filter(([file, text]) => file.startsWith(`${path}/`) && text.includes(params.query as string))
          .map(([file]) => ({ path: file, line: 1, col: 0, text: params.query, matches: [[0, (params.query as string).length]] }));
        return { searchId: params.searchId, hits, files: hits.length, capped: false, cancelled: false };
      }
      throw { code: "method_not_found" };
    });
  const source = (machineFiles = true) =>
    cloudFileSource(`machine:m:p/${checkout}`, machine(), false, checkout, undefined, machineFiles);
  const paths = (method: string) => asked.filter((call) => call.method === method).map((call) => call.params.path);

  it("lists, opens, saves and searches the linked checkout itself, never its slash-separated sibling", async () => {
    asked.length = 0;
    const files = source();
    expect((await files.listDir("")).map((entry) => entry.path)).toEqual(["src"]);
    expect((await files.listDir("src")).map((entry) => [entry.path, entry.isDir])).toEqual([["src/file\\name.ts", false]]);
    const opened = await files.readText("src/file\\name.ts");
    expect(opened.content).toBe("intended");
    expect(await files.stat("src/file\\name.ts")).toEqual({ version: "v1", etag: "etag-intended" });
    await files.writeText("src/file\\name.ts", "saved", opened.etag);
    const found = await files.search!({ query: "saved", regex: false, caseSensitive: true }, new AbortController().signal);
    expect(found.hits.map((hit) => hit.path)).toEqual(["src/file\\name.ts"]);

    expect(paths("fs.list")).toEqual([checkout, `${checkout}/src`]);
    expect(paths("fs.read")).toEqual([`${checkout}/src/file\\name.ts`]);
    expect(paths("fs.stat")).toEqual([`${checkout}/src/file\\name.ts`]);
    expect(paths("fs.write")).toEqual([`${checkout}/src/file\\name.ts`]);
    expect(paths("fs.search")).toEqual([checkout]);
    expect(disk[`${checkout}/src/file\\name.ts`]).toBe("saved");
    expect(disk[`${sibling}/src/file/name.ts`]).toBe("sibling");
    expect(disk[`${sibling}/src/file\\name.ts`]).toBe("sibling");
    // Nothing reached the sibling, whose name differs only by the separator.
    expect(asked.some((call) => typeof call.params.path === "string" && call.params.path.startsWith(sibling))).toBe(false);

    // Backslashes stay literal without opening a way out between them.
    for (const bad of ["..\\x", "src\\..\\..\\x", "../x", "src/../../x"]) await expect(files.readText(bad), bad).rejects.toThrow();
    expect(paths("fs.read")).toEqual([`${checkout}/src/file\\name.ts`]);
    files.dispose();

    // A cloud workspace's paths still split on either slash.
    asked.length = 0;
    const cloud = source(false);
    await cloud.readText("src/file\\name.ts");
    expect(paths("fs.read")).toEqual([`${sibling}/src/file/name.ts`]);
    cloud.dispose();
  });
});

describe("cloudFileSource reactivation across StrictMode remounts", () => {
  it("drops pre-dispose in-flight responses while allowing reads after re-registration", async () => {
    let releaseFirst: (value: unknown) => void = () => {};
    let listCalls = 0;
    const fakeClient = {
      call: vi.fn((method: string) => {
        if (method === "fs.list") {
          listCalls++;
          if (listCalls === 1) return new Promise((resolve) => (releaseFirst = resolve));
          return Promise.resolve({
            path: "",
            truncated: false,
            entries: [{ name: "README.md", path: "README.md", kind: "file", size: 4, modifiedMs: 1 }],
          });
        }
        return Promise.resolve({});
      }),
      watchFiles: vi.fn(async () => () => {}),
    };
    const source = cloudFileSource("machine:m-strict", fakeClient as never, false, "", undefined, true);
    const unregister1 = registerFileSource(source);
    const staleList = source.listDir("");

    // Simulated StrictMode cleanup
    unregister1();
    source.dispose();

    // Simulated StrictMode remount re-registers the same memoized source
    const unregister2 = registerFileSource(source);
    releaseFirst({ path: "", truncated: false, entries: [] });
    await expect(staleList).rejects.toBeInstanceOf(StaleRequestError);

    // Subsequent calls succeed on the reactivated source
    const fresh = await source.listDir("");
    expect(fresh.map((entry) => entry.name)).toEqual(["README.md"]);
    unregister2();
    source.dispose();
  });

  it("cloudFileSource listFiles/findFiles skips symlink/escaping dirs, guards cycles, and invalidates cache on mutation", async () => {
    let dirReads = 0;
    let fileAdded = false;
    const fakeClient = {
      call: vi.fn(async (method: string, params?: { path?: string }) => {
        if (method === "fs.list") {
          dirReads += 1;
          const p = params?.path ?? "";
          if (p === "") {
            return {
              path: "",
              truncated: false,
              entries: [
                { name: "src", path: "src", kind: "directory", size: 0, modifiedMs: 1 },
                { name: "loop-link", path: "loop-link", kind: "directory", symlink: true, size: 0, modifiedMs: 1 },
                { name: "escape-link", path: "escape-link", kind: "directory", escapes: true, size: 0, modifiedMs: 1 },
                { name: "node_modules", path: "node_modules", kind: "directory", size: 0, modifiedMs: 1 },
                { name: "README.md", path: "README.md", kind: "file", size: 10, modifiedMs: 1 },
                ...(fileAdded ? [{ name: "added.ts", path: "added.ts", kind: "file", size: 5, modifiedMs: 2 }] : []),
              ],
            };
          }
          if (p === "src") {
            return {
              path: "src",
              truncated: false,
              entries: [
                { name: "App.tsx", path: "src/App.tsx", kind: "file", size: 20, modifiedMs: 1 },
              ],
            };
          }
          return { path: p, truncated: false, entries: [] };
        }
        if (method === "fs.delete") {
          fileAdded = true;
          return {};
        }
        return {};
      }),
      watchFiles: vi.fn(async () => () => {}),
    };

    const source = cloudFileSource("cloud:org-1:ws-bfs", fakeClient as never, false);
    const list1 = await source.listFiles!();
    expect(list1).toEqual({ paths: ["README.md", "src/App.tsx"], truncated: false });
    // Only root and `src` were read — symlinks, escapes, and node_modules were skipped.
    expect(dirReads).toBe(2);

    // Cached read avoids duplicate RPCs.
    const hits = await source.findFiles!("app", 10);
    expect(hits.map((h) => h.path)).toEqual(["src/App.tsx"]);
    expect(dirReads).toBe(2);

    // Mutation invalidates the cached list immediately.
    await source.delete!("README.md");
    const list2 = await source.listFiles!();
    expect(list2.paths).toContain("added.ts");
    expect(dirReads).toBe(4);

    source.dispose();
  });

  it("retries transient initial watchFiles failures while listeners remain and cancels on dispose", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      let onChange: ((paths: string[] | null) => void) | null = null;
      const stop = vi.fn();
      const fakeClient = {
        connection: { state: "connected" },
        call: vi.fn(async () => ({})),
        watchFiles: vi.fn(async (_root: string, cb: (paths: string[] | null) => void) => {
          attempts++;
          if (attempts < 3) {
            const err = Object.assign(new Error("temporarily unavailable"), { code: "unavailable" });
            throw err;
          }
          onChange = cb;
          return stop;
        }),
      };

      const source = cloudFileSource("cloud:org-1:ws-watch-retry", fakeClient as never, false);
      const seen: (string[] | null)[] = [];
      const unwatch = source.watch!((paths) => seen.push(paths));

      // First attempt fails transiently.
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);

      // Exponential backoff retries until watchFiles succeeds.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempts).toBe(3);
      expect(onChange).not.toBeNull();
      onChange!(["src/recovered.ts"]);
      expect(seen).toEqual([["src/recovered.ts"]]);

      unwatch();
      source.dispose();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry permanent watchFiles refusals", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const fakeClient = {
        connection: { state: "connected" },
        call: vi.fn(async () => ({})),
        watchFiles: vi.fn(async () => {
          attempts++;
          throw Object.assign(new Error("not granted"), { code: "capability_not_granted" });
        }),
      };

      const source = cloudFileSource("cloud:org-1:ws-watch-perm", fakeClient as never, false);
      const unwatch = source.watch!(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(attempts).toBe(1);
      unwatch();
      source.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
