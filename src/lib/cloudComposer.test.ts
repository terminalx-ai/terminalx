import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
import { WorkspaceRpcError, type WorkspaceRpcClient, type WorkspaceYou } from "@terminalx/portable/workspace";
import {
  CLOUD_IMAGES_NEED_CONNECTION,
  CLOUD_IMAGES_NEED_RUNNING,
  CLOUD_IMAGES_OLD_RUNTIME,
  CLOUD_TOO_MANY_IMAGES,
  COMMANDS_RESTRICTED_NOTE,
  CloudImageError,
  MACHINE_FILES_OLD_RUNTIME,
  MACHINE_TOO_MANY_FILES,
  CLOUD_FILES_NEED_CONNECTION,
  CLOUD_FILES_NEED_RUNNING,
  CLOUD_FILES_OLD_RUNTIME,
  cloudComposerCommands,
  cloudComposerFiles,
  cloudComposerPrs,
  cloudFilesBlocked,
  cloudImagesBlocked,
  remoteProjectFiles,
  resetCloudComposer,
  uploadCloudImages,
  uploadAgentFiles,
} from "./cloudComposer";

const approver: WorkspaceYou = { userId: "u-me", role: "driver", canApprove: true, listed: true } as WorkspaceYou;
const plain: WorkspaceYou = { ...approver, canApprove: false };

function runtime(answer: unknown, capabilities = ["composer/1"]) {
  const call = vi.fn(async () => answer);
  const client = { connection: { state: "connected" }, hasCapability: (capability: string) => capabilities.includes(capability), call } as unknown as WorkspaceRpcClient;
  return { call, client };
}

const target = (client: WorkspaceRpcClient | null, you: WorkspaceYou | null = approver) => ({ workspaceKey: "cloud:o:w", sessionId: "s-1", tabId: "t-1", harness: "claude", client, you });

beforeEach(resetCloudComposer);

describe("a cloud tab's slash commands", () => {
  it("come from the runtime, once per session, agent and right", async () => {
    const { call, client } = runtime({ commands: [{ name: "review", description: "Review a PR", argumentHint: "[pr]", source: "builtin" }, { name: "", description: "nameless" }, null], restricted: false });
    const source = cloudComposerCommands(target(client))!;
    expect(source.known()).toBeNull();
    expect(await source.load()).toEqual({ commands: [{ name: "review", description: "Review a PR", argumentHint: "[pr]", source: "builtin" }], note: null });
    expect(call).toHaveBeenCalledWith("session.commands", { sessionId: "s-1", tabId: "t-1" });
    // Another tab of the same session and agent, and a later render, read what is known.
    const again = cloudComposerCommands({ ...target(client), tabId: "t-2" })!;
    expect(again.key).toBe(source.key);
    expect(again.known()?.commands.map((command) => command.name)).toEqual(["review"]);
    await again.load();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("says why a plain driver's list is shorter, and never shows them a list read with the right", async () => {
    const full = runtime({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    await cloudComposerCommands(target(full.client))!.load();
    const narrow = runtime({ commands: [{ name: "compact", description: "", source: "builtin" }], restricted: true });
    const source = cloudComposerCommands(target(narrow.client, plain))!;
    expect(source.known()).toBeNull();
    expect(await source.load()).toEqual({ commands: [{ name: "compact", description: "", source: "builtin" }], note: COMMANDS_RESTRICTED_NOTE });
    expect(source.key).not.toBe(cloudComposerCommands(target(narrow.client))!.key);
  });

  it("asks nothing while the runtime is not connected: what was listed stays, and connecting reads again", async () => {
    const offline = cloudComposerCommands(target(null))!;
    expect(await offline.load()).toEqual({ commands: [], note: null });
    const { call, client } = runtime({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    const live = cloudComposerCommands(target(client))!;
    expect(live.key).not.toBe(offline.key);
    await live.load();
    expect(call).toHaveBeenCalledTimes(1);
    expect((await cloudComposerCommands(target(null))!.load()).commands.map((command) => command.name)).toEqual(["review"]);
  });

  it("is absent on a runtime from before composer/1", () => {
    const { call, client } = runtime({}, ["session/1"]);
    expect(cloudComposerCommands(target(client))).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("an empty list is not kept: the CLI may not have answered yet, so the next reading asks again", async () => {
    const { call, client } = runtime(null);
    call.mockResolvedValueOnce({ commands: [], restricted: false });
    const source = cloudComposerCommands(target(client))!;
    expect(await source.load()).toEqual({ commands: [], note: null });
    expect(source.known()).toBeNull();
    call.mockResolvedValueOnce({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    expect((await source.load()).commands.map((command) => command.name)).toEqual(["review"]);
    expect(source.known()?.commands).toHaveLength(1);
    await source.load();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("asks once while a listing is on its way", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { call, client } = runtime(null);
    call.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = cloudComposerCommands(target(client))!.load();
    const second = cloudComposerCommands({ ...target(client), tabId: "t-2" })!.load();
    answer({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    expect(await first).toEqual(await second);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps a list under the right the runtime made it for, not the one this desktop assumed", async () => {
    // The desktop still believes this person may approve; the runtime already answers as for a plain driver.
    const narrow = runtime({ commands: [{ name: "compact", description: "", source: "builtin" }], restricted: true });
    const asApprover = cloudComposerCommands(target(narrow.client))!;
    expect((await asApprover.load()).note).toBe(COMMANDS_RESTRICTED_NOTE);
    // It is not remembered as an approver's list, and is what a plain driver's composer finds.
    expect(asApprover.known()).toBeNull();
    expect(cloudComposerCommands(target(narrow.client, plain))!.known()?.commands.map((command) => command.name)).toEqual(["compact"]);
    // The other way round: a full list handed to someone believed restricted is not shown to a plain driver later.
    resetCloudComposer();
    const full = runtime({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    await cloudComposerCommands(target(full.client, plain))!.load();
    expect(cloudComposerCommands(target(full.client, plain))!.known()).toBeNull();
    expect(cloudComposerCommands(target(full.client))!.known()?.commands).toHaveLength(1);
  });

  it("a failed listing is asked again", async () => {
    const { call, client } = runtime(null);
    call.mockRejectedValueOnce(new Error("timeout"));
    const source = cloudComposerCommands(target(client))!;
    await expect(source.load()).rejects.toThrow("timeout");
    call.mockResolvedValueOnce({ commands: [{ name: "review", description: "", source: "builtin" }], restricted: false });
    expect((await source.load()).commands).toHaveLength(1);
  });
});

describe("a cloud tab's file mentions", () => {
  const where = { workspaceKey: "cloud:o:w", sessionId: "s-1" };

  it("search the session's directory on the runtime", async () => {
    const { call, client } = runtime({ files: [{ path: "src/auth/login.rs", name: "login.rs", score: 140 }, { path: "docs/login.md" }, { name: "pathless" }, null] }, ["composer/1", "composer/2"]);
    const files = cloudComposerFiles({ ...where, client })!;
    expect(await files.search("login", 30)).toEqual([
      { path: "src/auth/login.rs", name: "login.rs", score: 140 },
      { path: "docs/login.md", name: "login.md", score: 0 },
    ]);
    expect(call).toHaveBeenCalledWith("session.files", { sessionId: "s-1", query: "login", limit: 30 });
  });

  it("are not offered while the runtime is not connected, or on a runtime from before composer/2", () => {
    expect(cloudComposerFiles({ ...where, client: null })).toBeNull();
    const old = runtime({}, ["composer/1"]);
    expect(cloudComposerFiles({ ...where, client: old.client })).toBeNull();
    const asleep = { connection: { state: "suspended" }, hasCapability: () => false, call: vi.fn() } as unknown as WorkspaceRpcClient;
    expect(cloudComposerFiles({ ...where, client: asleep })).toBeNull();
    expect(old.call).not.toHaveBeenCalled();
  });
});

describe("a cloud tab's images", () => {
  const where = { sessionId: "s-1", tabId: "t-1" };
  function uploader(refuse?: WorkspaceRpcError) {
    const mutate = vi.fn(async (_method: string, _params: Record<string, unknown>) => {
      if (refuse) throw refuse;
      return {};
    });
    return { mutate, client: { mutate } as unknown as WorkspaceRpcClient };
  }

  it("are uploaded to the runtime in parts that each decode by themselves, and named by id", async () => {
    const { mutate, client } = uploader();
    // 600,000 base64 characters: one full part of 384 KiB and a rest.
    const large = "QUJD".repeat(150_000);
    const refs = await uploadCloudImages(client, where, [
      { mediaType: "image/png", data: large, name: "large.png" },
      { mediaType: "image/webp", data: "YWJj" },
    ]);
    expect(refs).toEqual([
      { id: expect.stringMatching(/^att-[0-9a-f]{32}$/), mediaType: "image/png", name: "large.png" },
      { id: expect.stringMatching(/^att-[0-9a-f]{32}$/), mediaType: "image/webp" },
    ]);
    const sent = mutate.mock.calls.map(([method, params]) => ({ method, ...params, data: (params.data as string).length }));
    expect(sent).toEqual([
      { method: "session.attach", ...where, attachmentId: refs[0]!.id, mediaType: "image/png", name: "large.png", offset: 0, data: 524_288, last: false },
      { method: "session.attach", ...where, attachmentId: refs[0]!.id, mediaType: "image/png", name: "large.png", offset: 393_216, data: 75_712, last: true },
      { method: "session.attach", ...where, attachmentId: refs[1]!.id, mediaType: "image/webp", offset: 0, data: 4, last: true },
    ]);
    expect(mutate.mock.calls.map(([, params]) => params.data).slice(0, 2).join("")).toBe(large);
    expect(mutate.mock.calls.every(([, params]) => (params.data as string).length % 4 === 0)).toBe(true);
  });

  it("upload one attachment under one id, so a send tried again leaves no second upload behind", async () => {
    const { mutate, client } = uploader();
    const image = { mediaType: "image/png", data: "YWJj", name: "shot.png" };
    const first = await uploadCloudImages(client, where, [image, image]);
    const again = await uploadCloudImages(client, where, [image]);
    expect(first).toEqual([{ id: expect.stringMatching(/^att-[0-9a-f]{32}$/), mediaType: "image/png", name: "shot.png" }]);
    expect(again).toEqual(first);
    expect(mutate.mock.calls.map(([, params]) => params.attachmentId)).toEqual([first[0]!.id, first[0]!.id]);
    // The same picture attached anew is another attachment.
    const [other] = await uploadCloudImages(client, where, [{ ...image }]);
    expect(other!.id).not.toBe(first[0]!.id);
  });

  it("say in words why one was refused, and never send more than a message carries", async () => {
    const refused = uploader(new WorkspaceRpcError("invalid_params", "the image is larger than 5 MB", "session.attach"));
    const failure = await uploadCloudImages(refused.client, where, [{ mediaType: "image/png", data: "YWJj", name: "huge.png" }]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudImageError);
    expect((failure as Error).message).toBe("huge.png was not sent: the image is larger than 5 MB.");
    const many = Array.from({ length: 9 }, () => ({ mediaType: "image/png", data: "YWJj" }));
    const { mutate, client } = uploader();
    await expect(uploadCloudImages(client, where, many)).rejects.toThrow(CLOUD_TOO_MANY_IMAGES);
    expect(mutate).not.toHaveBeenCalled();
    // A dropped connection is not a refusal: the caller sees it as it is.
    const dropped = uploader();
    dropped.mutate.mockRejectedValueOnce(new Error("connection closed"));
    await expect(uploadCloudImages(dropped.client, where, [{ mediaType: "image/png", data: "YWJj" }])).rejects.not.toBeInstanceOf(CloudImageError);
  });

  it("need a connected runtime that takes them", () => {
    expect(cloudImagesBlocked(null, true)).toBe(CLOUD_IMAGES_NEED_RUNNING);
    expect(cloudImagesBlocked({ connection: { state: "suspended" }, hasCapability: () => false } as unknown as WorkspaceRpcClient, true)).toBe(CLOUD_IMAGES_NEED_RUNNING);
    // Reconnecting or offline is not "starting": nothing is started for it.
    expect(cloudImagesBlocked({ connection: { state: "reconnecting" }, hasCapability: () => false } as unknown as WorkspaceRpcClient, false)).toBe(CLOUD_IMAGES_NEED_CONNECTION);
    expect(cloudImagesBlocked(null, false)).toBe(CLOUD_IMAGES_NEED_CONNECTION);
    expect(cloudImagesBlocked(runtime({}, ["composer/1", "composer/2"]).client, false)).toBe(CLOUD_IMAGES_OLD_RUNTIME);
    expect(cloudImagesBlocked(runtime({}, ["composer/3"]).client, false)).toBeNull();
  });
});

describe("a machine tab's files (PRO-407)", () => {
  const where = { sessionId: "s-1", tabId: "t-1" };
  function machine(capabilities = ["composer/3", "composer/4"], refuse?: WorkspaceRpcError) {
    const mutate = vi.fn(async (_method: string, _params: Record<string, unknown>) => {
      if (refuse) throw refuse;
      return {};
    });
    return { mutate, client: { mutate, hasCapability: (capability: string) => capabilities.includes(capability) } as unknown as WorkspaceRpcClient };
  }
  /** This computer's file, read part by part: 400 KiB, so one full part of 384 KiB and a rest. */
  const SIZE = 400 * 1024;
  function picked() {
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string, args: { path: string; offset: number }) => {
      if (command !== "read_attachment_part") throw new Error(command);
      const bytes = Math.max(0, Math.min(384 * 1024, SIZE - args.offset));
      return { data: `part@${args.offset}`, bytes, size: SIZE };
    });
  }

  it("upload a picked file's bytes in parts, named by its last segment, never by a path of this computer", async () => {
    picked();
    const { mutate, client } = machine();
    const refs = await uploadAgentFiles(client, where, [{ name: "/Users/me/private/report.pdf", path: "/Users/me/private/report.pdf", mediaType: "application/pdf" }]);
    expect(refs).toEqual([{ id: expect.stringMatching(/^att-[0-9a-f]{32}$/), name: "report.pdf", mediaType: "application/pdf" }]);
    expect(mocks.invoke.mock.calls).toEqual([
      ["read_attachment_part", { path: "/Users/me/private/report.pdf", offset: 0 }],
      ["read_attachment_part", { path: "/Users/me/private/report.pdf", offset: 393_216 }],
    ]);
    expect(mutate.mock.calls).toEqual([
      ["session.attach", { ...where, attachmentId: refs[0]!.id, kind: "file", name: "report.pdf", mediaType: "application/pdf", offset: 0, data: "part@0", last: false }],
      ["session.attach", { ...where, attachmentId: refs[0]!.id, kind: "file", name: "report.pdf", mediaType: "application/pdf", offset: 393_216, data: "part@393216", last: true }],
    ]);
    // Nothing the machine is told names where the file was.
    expect(JSON.stringify(mutate.mock.calls)).not.toContain("/Users/me");
  });

  it("upload a pasted file's base64 in parts, and an empty file as one empty last part", async () => {
    const { mutate, client } = machine();
    const large = "QUJD".repeat(150_000);
    const refs = await uploadAgentFiles(client, where, [{ name: "notes.txt", data: large }, { name: "empty.log", data: "" }]);
    expect(refs.map((ref) => ref.name)).toEqual(["notes.txt", "empty.log"]);
    const sent = mutate.mock.calls.map(([, params]) => ({ name: params.name, offset: params.offset, data: (params.data as string).length, last: params.last, mediaType: params.mediaType }));
    expect(sent).toEqual([
      { name: "notes.txt", offset: 0, data: 524_288, last: false, mediaType: "" },
      { name: "notes.txt", offset: 393_216, data: 75_712, last: true, mediaType: "" },
      { name: "empty.log", offset: 0, data: 0, last: true, mediaType: "" },
    ]);
  });

  it("say why a file was not sent, and send nothing to a machine that takes images only or to a full message", async () => {
    const refused = machine(undefined, new WorkspaceRpcError("invalid_params", "terminalx.json is a name TerminalX uses for session files. Rename it and attach it again", "session.attach"));
    await expect(uploadAgentFiles(refused.client, where, [{ name: "terminalx.json", data: "e30=" }])).rejects.toThrow(
      "terminalx.json was not sent: terminalx.json is a name TerminalX uses for session files. Rename it and attach it again.",
    );
    const old = machine(["composer/3"]);
    await expect(uploadAgentFiles(old.client, where, [{ name: "a.txt", data: "YQ==" }])).rejects.toThrow(MACHINE_FILES_OLD_RUNTIME);
    expect(old.mutate).not.toHaveBeenCalled();
    const full = machine();
    const nine = Array.from({ length: 9 }, (_, index) => ({ name: `${index}.txt`, data: "YQ==" }));
    await expect(uploadAgentFiles(full.client, where, nine, 2)).rejects.toThrow(MACHINE_TOO_MANY_FILES);
    expect(full.mutate).not.toHaveBeenCalled();
    // A file that cannot be read here is refused in words before anything goes.
    mocks.invoke.mockReset();
    mocks.invoke.mockRejectedValue(new Error("report.pdf can’t be read."));
    const unread = machine();
    const failure = await uploadAgentFiles(unread.client, where, [{ name: "report.pdf", path: "/tmp/report.pdf" }]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudImageError);
    expect((failure as Error).message).toBe("report.pdf was not sent: report.pdf can’t be read.");
    expect(unread.mutate).not.toHaveBeenCalled();
  });
});

describe("a remote tab's # list (#1329)", () => {
  const where = (client: WorkspaceRpcClient | null) => ({ workspaceKey: "cloud:o:w", sessionId: "s-1", client });

  it("is the runtime's, only while it is connected and serves composer/5 with file uploads", () => {
    expect(cloudComposerPrs(where(null))).toBeNull();
    expect(cloudComposerPrs(where(runtime({}, ["composer/4"]).client))).toBeNull();
    expect(cloudComposerPrs(where(runtime({}, ["composer/5"]).client))).toBeNull();
    const asleep = { ...runtime({}, ["composer/4", "composer/5"]).client, connection: { state: "suspended" } } as unknown as WorkspaceRpcClient;
    expect(cloudComposerPrs(where(asleep))).toBeNull();
    expect(cloudComposerPrs(where(runtime({}, ["composer/4", "composer/5"]).client))?.key).toBe("cloud:o:w|s-1");
  });

  it("searches the session's pull requests there and leaves out what is not one", async () => {
    const { call, client } = runtime({ prs: [{ number: 12, title: "Fix parser" }, { number: 0 }, null, { title: "no number" }] }, ["composer/4", "composer/5"]);
    const found = await cloudComposerPrs(where(client))!.search("12");
    expect(call).toHaveBeenCalledWith("session.prs", { sessionId: "s-1", query: "12" });
    expect(found.map((pr) => pr.number)).toEqual([12]);
  });

  it("picks a pull request as a Markdown file read there, its text intact", async () => {
    const text = "# #12 Fix parser — naïve ✓\n";
    const { call, client } = runtime({ number: 12, name: "pr-12.md", text, truncated: false }, ["composer/4", "composer/5"]);
    const picked = await cloudComposerPrs(where(client))!.pick(12);
    expect(call).toHaveBeenCalledWith("session.prContext", { sessionId: "s-1", number: 12 });
    expect("file" in picked).toBe(true);
    const file = (picked as { file: { name: string; data: string; mediaType: string } }).file;
    expect(file.name).toBe("pr-12.md");
    expect(file.mediaType).toBe("text/markdown");
    expect(new TextDecoder().decode(Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0)))).toBe(text);
    // A name the runtime should not have sent is not used.
    const odd = runtime({ name: "../../etc/passwd", text: "x" }, ["composer/4", "composer/5"]);
    expect(((await cloudComposerPrs(where(odd.client))!.pick(7)) as { file: { name: string } }).file.name).toBe("pr-7.md");
  });
});

describe("a cloud tab's files (#1329)", () => {
  it("need a connected runtime that serves composer/4", () => {
    expect(cloudFilesBlocked(null, true)).toBe(CLOUD_FILES_NEED_RUNNING);
    expect(cloudFilesBlocked(null, false)).toBe(CLOUD_FILES_NEED_CONNECTION);
    expect(cloudFilesBlocked(runtime({}, ["composer/3"]).client, false)).toBe(CLOUD_FILES_OLD_RUNTIME);
    expect(cloudFilesBlocked(runtime({}, ["composer/3", "composer/4"]).client, false)).toBeNull();
  });
});

describe("pre-session remote project file mentions (remoteProjectFiles)", () => {
  it("walks fs.list recursively, skips ignored dirs and escaping symlinks, ranks matches, and caches the index", async () => {
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method !== "fs.list") throw new Error(`unexpected ${method}`);
      if (params?.path === "") {
        return {
          path: "",
          entries: [
            { name: "README.md", path: "README.md", kind: "file" },
            { name: "src", path: "src", kind: "directory" },
            { name: "node_modules", path: "node_modules", kind: "directory" },
            { name: ".git", path: ".git", kind: "directory" },
            { name: "outside", path: "outside", kind: "symlink", escapes: true },
          ],
          truncated: false,
        };
      }
      if (params?.path === "src") {
        return {
          path: "src",
          entries: [
            { name: "index.ts", path: "src/index.ts", kind: "file" },
            { name: "auth.ts", path: "src/auth.ts", kind: "file" },
          ],
          truncated: false,
        };
      }
      return { path: String(params?.path ?? ""), entries: [], truncated: false };
    });
    const client = {
      connection: { state: "connected" },
      hasCapability: (cap: string) => cap === "fs/1",
      call,
    } as unknown as WorkspaceRpcClient;

    const files = remoteProjectFiles({ key: "machine:m1:p1", client })!;
    expect(files).not.toBeNull();

    const emptyHits = await files.search("", 10);
    expect(emptyHits.map((hit) => hit.path)).toEqual(["README.md", "src/auth.ts", "src/index.ts"]);

    const queried = await files.search("index", 10);
    expect(queried.map((hit) => hit.path)).toEqual(["src/index.ts"]);

    // Ignored directories were never listed, and the second query hit the cache.
    expect(call.mock.calls.map(([, params]) => (params as { path?: string })?.path)).toEqual(["", "src"]);
  });

  it("returns null while disconnected or without fs/1", () => {
    expect(remoteProjectFiles({ key: "cloud:o:w", client: null })).toBeNull();
    const noFs = runtime({}, ["composer/1"]).client;
    expect(remoteProjectFiles({ key: "cloud:o:w", client: noFs })).toBeNull();
    const offline = { connection: { state: "suspended" }, hasCapability: () => true, call: vi.fn() } as unknown as WorkspaceRpcClient;
    expect(remoteProjectFiles({ key: "cloud:o:w", client: offline })).toBeNull();
  });
});
