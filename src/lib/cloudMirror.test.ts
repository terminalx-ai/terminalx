import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (target: { orgId: string; workspaceId: string }, client: unknown) => void | (() => void);

const mocks = vi.hoisted(() => ({
  api: {
    cloudMirrorStatus: vi.fn(),
    cloudMirrorEnable: vi.fn(),
    cloudMirrorDisable: vi.fn(),
    cloudMirrorCheck: vi.fn(),
    cloudMirrorPlan: vi.fn(),
    cloudMirrorStage: vi.fn(),
    cloudMirrorPublish: vi.fn(),
    cloudMirrorResolve: vi.fn(),
    cloudMirrorList: vi.fn(),
    cloudMirrorPurge: vi.fn(),
    cloudMirrorClaimOwner: vi.fn(),
    cloudMirrorNoteUnreadable: vi.fn(),
    cloudSyncWatchStart: vi.fn(),
    cloudSyncWatchStop: vi.fn(),
    cloudSyncScan: vi.fn(),
    cloudSyncQueue: vi.fn(),
    cloudSyncReadUpload: vi.fn(),
    cloudSyncAck: vi.fn(),
    cloudMirrorSetWritable: vi.fn(),
    cloudSyncConflicts: vi.fn(),
    cloudSyncRecordConflict: vi.fn(),
    cloudSyncReadConflictLocal: vi.fn(),
    cloudSyncResolveConflict: vi.fn(),
  },
  listeners: new Set<Listener>(),
  connected: new Map<string, unknown>(),
  retain: vi.fn(),
  wake: vi.fn(),
  readMirrorManifest: vi.fn(),
  readRemoteFile: vi.fn(),
  writeRemoteFile: vi.fn(),
  statRemote: vi.fn(),
  prefs: { syncFilesInNewCloudWorkspaces: false },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("@/lib/prefs", () => ({ getPrefs: () => mocks.prefs }));
vi.mock("@/lib/cloudConnections", () => ({
  onCloudConnected: (listener: Listener) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  },
  connectedCloudClient: (key: string) => mocks.connected.get(key) ?? null,
  // Present so that a call would be seen: the mirror must never make one.
  retainCloudConnection: mocks.retain,
  wakeCloudConnection: mocks.wake,
}));
vi.mock("@terminalx/portable/workspaceMirror", async () => {
  const actual = await vi.importActual<typeof import("@terminalx/portable/workspaceMirror")>("@terminalx/portable/workspaceMirror");
  return { ...actual, readMirrorManifest: mocks.readMirrorManifest };
});
vi.mock("@terminalx/portable/workspaceFiles", () => ({
  FS_PART_BYTES: 384 * 1024,
  readRemoteFile: mocks.readRemoteFile,
  writeRemoteFile: mocks.writeRemoteFile,
  statRemote: mocks.statRemote,
  isConflict: (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && (error as { code: unknown }).code === "conflict"),
}));

const mirror = await import("@/lib/cloudMirror");

const target = { orgId: "org-1", workspaceId: "ws-1" };
const KEY = "cloud:org-1:ws-1";
const ROOT = "/Users/someone/.raccoon/cloud-mirrors/org-1/ws-1/files";

/** Everything sent to the workspace in a test, to check what leaves this computer. */
let sent: unknown[] = [];
const client = (capabilities = ["fs/1", "mirror/1"]) => ({ hasCapability: (capability: string) => capabilities.includes(capability) });

const revision = (manifestId: string) => ({ manifestId, atMs: 1, files: 2, bytes: 6, repositories: [{ repo: ".", branch: "main", head: "a".repeat(40) }] });
const status = (enabled: boolean, manifestId: string | null = null) => ({ enabled, root: ROOT, revision: manifestId ? revision(manifestId) : null, files: manifestId ? 2 : 0 });
const manifest = (manifestId: string, paths: string[]) => ({
  manifestId,
  repositories: [{ repo: ".", branch: "main", head: "a".repeat(40) }],
  entries: paths.map((path) => ({ path, size: 3, version: `${manifestId}-${path}`, executable: false })),
  totalBytes: paths.length * 3,
  skipped: { secret: 1, toolConfig: 0, gitDirectory: 0, excluded: 0, symlink: 0, unsupported: 0, tooLarge: 0 },
  truncated: false,
});
const refused = { secret: 0, toolConfig: 0, gitDirectory: 0, collision: 0, tooLong: 0, invalid: 0, onDisk: 0 };
const plan = (fetch: string[], patch: Record<string, unknown> = {}) => ({ fetch, fetchBytes: fetch.length * 3, remove: 0, unchanged: 0, diverged: [], divergedTotal: 0, refused, upToDate: false, ...patch });

/** A workspace connects because someone opened it. Returns its disconnect. */
function connect(rpc: unknown = client()): () => void {
  mocks.connected.set(KEY, rpc);
  const cleanups = [...mocks.listeners].map((listener) => listener(target, rpc));
  return () => {
    mocks.connected.delete(KEY);
    for (const cleanup of cleanups) cleanup?.();
  };
}

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

beforeEach(async () => {
  vi.useFakeTimers();
  sent = [];
  for (const mock of Object.values(mocks.api)) mock.mockReset();
  mocks.readMirrorManifest.mockReset();
  mocks.readRemoteFile.mockReset();
  mocks.writeRemoteFile.mockReset();
  mocks.statRemote.mockReset();
  mocks.retain.mockReset();
  mocks.wake.mockReset();
  mocks.connected.clear();
  mocks.prefs.syncFilesInNewCloudWorkspaces = false;
  mocks.api.cloudSyncWatchStart.mockResolvedValue(undefined);
  mocks.api.cloudSyncWatchStop.mockResolvedValue(undefined);
  mocks.api.cloudSyncScan.mockResolvedValue([]);
  mocks.api.cloudSyncQueue.mockResolvedValue([]);
  mocks.api.cloudSyncAck.mockResolvedValue(0);
  mocks.api.cloudMirrorSetWritable.mockResolvedValue(status(true));
  mocks.api.cloudSyncConflicts.mockResolvedValue([]);
  mocks.api.cloudSyncRecordConflict.mockResolvedValue([]);
  mocks.api.cloudSyncResolveConflict.mockResolvedValue({ conflicts: [], cloudCopyPath: null });
  mocks.readMirrorManifest.mockImplementation(async () => {
    sent.push({ method: "mirror.manifest" });
    return manifest("m1", ["a.ts", "b.ts"]);
  });
  mocks.readRemoteFile.mockImplementation(async (_client: unknown, path: string) => {
    sent.push({ method: "fs.read", path });
    return { path, etag: `etag-${path}`, bytes: new Uint8Array([1, 2, 3]) };
  });
  mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["a.ts", "b.ts"]));
  mocks.api.cloudMirrorStage.mockResolvedValue(undefined);
  mocks.api.cloudMirrorPublish.mockResolvedValue({ status: status(true, "m1"), diverged: [], divergedTotal: 0, written: 2, removed: 0, takenBack: 0 });
  mocks.api.cloudMirrorCheck.mockResolvedValue({ diverged: [], divergedTotal: 0, discarded: 0 });
  mocks.api.cloudMirrorClaimOwner.mockResolvedValue(0);
  mirror.bootCloudMirrors();
  await mirror.claimCloudMirrorOwner("ada@example.com");
  mocks.api.cloudMirrorClaimOwner.mockClear();
});

afterEach(() => {
  mirror.resetCloudMirrors();
  mocks.listeners.clear();
  vi.useRealTimers();
});

describe("the local mirror's sync loop", () => {
  it("does nothing for a workspace whose mirror is off", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(false));
    connect();
    await settle();
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 3);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("off");
    expect(mocks.readMirrorManifest).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorPlan).not.toHaveBeenCalled();
  });

  it("syncs when the workspace connects, then again every 30 s while it stays connected", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    connect();
    await settle();
    // Each file goes to the native side with the size the manifest listed, which it enforces.
    expect(mocks.api.cloudMirrorStage.mock.calls.map(([, , path, , size, etag]) => [path, size, etag])).toEqual([["a.ts", 3, "etag-a.ts"], ["b.ts", 3, "etag-b.ts"]]);
    expect(mocks.readRemoteFile.mock.calls.map(([, path, options]) => [path, options.maxBytes])).toEqual([["a.ts", 3], ["b.ts", 3]]);
    expect(mocks.api.cloudMirrorPublish).toHaveBeenCalledWith("org-1", "ws-1", expect.objectContaining({ manifestId: "m1" }), { "a.ts": "etag-a.ts", "b.ts": "etag-b.ts" });
    const state = mirror.cloudMirrorState(KEY);
    expect(state.phase).toBe("synced");
    expect(state.revision?.manifestId).toBe("m1");
    expect(state.root).toBe(ROOT);
    expect(state.skipped?.secret).toBe(1);

    // Unchanged workspace: the same manifest id, nothing read, only local changes checked.
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(2);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(2);
    expect(mocks.api.cloudMirrorPlan).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudMirrorCheck).toHaveBeenCalledTimes(1);

    // The workspace changes one file.
    mocks.readMirrorManifest.mockResolvedValue(manifest("m2", ["a.ts", "b.ts"]));
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["b.ts"], { unchanged: 1 }));
    mocks.api.cloudMirrorPublish.mockResolvedValue({ status: status(true, "m2"), diverged: [], divergedTotal: 0, written: 1, removed: 0 });
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(3);
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m2");
  });

  it("never opens a connection or wakes a workspace, and stops when the connection goes away", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    const disconnect = connect();
    await settle();
    disconnect();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m1");
    const scans = mocks.readMirrorManifest.mock.calls.length;
    // A long time with the workspace stopped: no timer is left, nothing is asked.
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 100);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(scans);
    expect(vi.getTimerCount()).toBe(0);
    // Asking for a sync or turning it on while not connected reads nothing either.
    await mirror.syncCloudMirrorNow(target);
    mocks.api.cloudMirrorEnable.mockResolvedValue(status(true, "m1"));
    await mirror.setCloudMirrorEnabled(target, true);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(scans);
    expect(mocks.retain).not.toHaveBeenCalled();
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it("sends the workspace only a manifest request and workspace-relative paths, never the mirror's location", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    connect();
    await settle();
    expect(sent).toEqual([{ method: "mirror.manifest" }, { method: "fs.read", path: "a.ts" }, { method: "fs.read", path: "b.ts" }]);
    const toWorkspace = JSON.stringify([...sent, ...mocks.readMirrorManifest.mock.calls.map((call) => call.slice(1)), ...mocks.readRemoteFile.mock.calls.map((call) => call.slice(1))]);
    expect(toWorkspace).not.toContain("cloud-mirrors");
    expect(toWorkspace).not.toContain("/Users/");
    expect(toWorkspace).not.toContain(ROOT);
    // And the native side is told ids and relative paths, never asked to write somewhere named by the caller.
    for (const [org, workspace, path] of mocks.api.cloudMirrorStage.mock.calls) expect([org, workspace, String(path).startsWith("/")]).toEqual(["org-1", "ws-1", false]);
  });

  it("stops at a local divergence, writes nothing, and resumes only after the person resolves it", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m0"));
    const diverged = [{ path: "a.ts", reason: "modified" }];
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan([], { diverged, divergedTotal: 1 }));
    connect();
    await settle();
    let state = mirror.cloudMirrorState(KEY);
    expect(state.phase).toBe("diverged");
    expect(state.diverged).toEqual(diverged);
    expect(state.revision?.manifestId).toBe("m0");
    expect(mocks.readRemoteFile).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorStage).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorPublish).not.toHaveBeenCalled();
    // Still diverged on later scans; nothing resolves by itself.
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 2);
    expect(mocks.api.cloudMirrorResolve).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorPublish).not.toHaveBeenCalled();

    mocks.api.cloudMirrorResolve.mockResolvedValue({ paths: 1, exportedTo: `${ROOT}/../exports/1` });
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["a.ts"]));
    const exportedTo = await mirror.resolveCloudMirror(target, "export");
    expect(exportedTo).toContain("exports");
    expect(mocks.api.cloudMirrorResolve).toHaveBeenCalledWith("org-1", "ws-1", expect.objectContaining({ manifestId: "m1" }), "export");
    state = mirror.cloudMirrorState(KEY);
    expect(state.phase).toBe("synced");
    expect(state.diverged).toEqual([]);
  });

  it("notices a local edit of an unchanged workspace", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    mocks.api.cloudMirrorCheck.mockResolvedValue({ diverged: [{ path: "b.ts", reason: "deleted" }], divergedTotal: 1, discarded: 0 });
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("diverged");
    expect(mocks.api.cloudMirrorPlan).not.toHaveBeenCalled();
  });

  // #451: the workspace had not changed, so the scan after a discard only checked for local changes,
  // found none (the discarded paths are answered) and said "Files synced" with the edits still on disk.
  it("after a discard on an unchanged workspace, fetches the files before it says synced", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    const diverged = [{ path: "a.ts", reason: "modified" }, { path: "b.ts", reason: "deleted" }];
    mocks.api.cloudMirrorCheck.mockResolvedValue({ diverged, divergedTotal: 2, discarded: 0 });
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("diverged");
    expect(mocks.api.cloudMirrorPlan).not.toHaveBeenCalled();

    // The answer is recorded: no divergence any more, and two paths still to put back.
    mocks.api.cloudMirrorResolve.mockResolvedValue({ paths: 2, exportedTo: null });
    mocks.api.cloudMirrorCheck.mockResolvedValue({ diverged: [], divergedTotal: 0, discarded: 2 });
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["a.ts", "b.ts"]));
    let finish: (value: unknown) => void = () => undefined;
    mocks.api.cloudMirrorPublish.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const resolving = mirror.resolveCloudMirror(target, "discard");
    await settle();
    // Not synced while the files are still being put back.
    expect(mirror.cloudMirrorState(KEY).phase).toBe("syncing");
    expect(mocks.readRemoteFile.mock.calls.map(([, path]) => path)).toEqual(["a.ts", "b.ts"]);
    expect(mocks.api.cloudMirrorStage.mock.calls.map(([, , path]) => path)).toEqual(["a.ts", "b.ts"]);

    mocks.api.cloudMirrorCheck.mockResolvedValue({ diverged: [], divergedTotal: 0, discarded: 0 });
    finish({ status: status(true, "m1"), diverged: [], divergedTotal: 0, written: 2, removed: 0, takenBack: 0 });
    await resolving;
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");

    // Nothing owed any more: the next scan of the unchanged workspace reads nothing.
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.api.cloudMirrorPlan).toHaveBeenCalledTimes(1);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(2);
  });

  it("reports a failure with its reason, keeps the last successful revision, and tries again", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m0"));
    mocks.readRemoteFile.mockRejectedValueOnce(new Error("the connection closed"));
    connect();
    await settle();
    let state = mirror.cloudMirrorState(KEY);
    expect([state.phase, state.error]).toEqual(["failed", "the connection closed"]);
    expect(state.revision?.manifestId).toBe("m0");
    expect(mocks.api.cloudMirrorPublish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    state = mirror.cloudMirrorState(KEY);
    expect([state.phase, state.error]).toEqual(["synced", null]);

    // More files than a mirror holds: failed with the reason, nothing planned.
    mocks.readMirrorManifest.mockResolvedValue({ ...manifest("m3", ["a.ts"]), truncated: true });
    const plans = mocks.api.cloudMirrorPlan.mock.calls.length;
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("failed");
    expect(mirror.cloudMirrorState(KEY).error).toMatch(/more files/);
    expect(mocks.api.cloudMirrorPlan).toHaveBeenCalledTimes(plans);
  });

  it("adds what this computer left out to what the workspace left out", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["a.ts"], { refused: { ...refused, secret: 1, gitDirectory: 4, collision: 2 } }));
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).skipped).toMatchObject({ secret: 2, gitDirectory: 4, collision: 2, toolConfig: 0 });
  });

  it("removes the copy of a workspace the person can no longer open, and every copy at sign-out", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.api.cloudMirrorPurge.mockResolvedValue(2);
    mocks.api.cloudMirrorList.mockResolvedValue([
      { organizationId: "org-1", workspaceId: "ws-1" },
      { organizationId: "org-1", workspaceId: "ws-kept" },
      { organizationId: "org-2", workspaceId: "ws-other" },
    ]);
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
    // The organization's list no longer has ws-1 for this person (role none, or deleted).
    await mirror.purgeCloudMirrors((orgId, workspaceId) => orgId !== "org-1" || workspaceId === "ws-kept");
    expect(mocks.api.cloudMirrorPurge.mock.calls).toEqual([["org-1", "ws-1"]]);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("off");
    // Its loop is stopped: nothing more is read from that workspace.
    const scans = mocks.readMirrorManifest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 3);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(scans);

    mocks.api.cloudMirrorPurge.mockClear();
    await mirror.purgeCloudMirrors(() => false);
    expect(mocks.api.cloudMirrorPurge.mock.calls.map(([, workspace]) => workspace)).toEqual(["ws-1", "ws-kept", "ws-other"]);
    expect(mocks.retain).not.toHaveBeenCalled();
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it("turns a mirror on only for the signed-in account, and tells the native side whose it is", async () => {
    mocks.api.cloudMirrorEnable.mockResolvedValue(status(true));
    // Nobody has been reported as signed in yet.
    mirror.resetCloudMirrors();
    await expect(mirror.setCloudMirrorEnabled(target, true)).rejects.toThrow(/Sign in/);
    expect(mocks.api.cloudMirrorEnable).not.toHaveBeenCalled();
    mocks.api.cloudMirrorClaimOwner.mockResolvedValue(0);
    await mirror.claimCloudMirrorOwner("ada@example.com");
    await mirror.setCloudMirrorEnabled(target, true);
    expect(mocks.api.cloudMirrorEnable).toHaveBeenCalledWith("org-1", "ws-1", "ada@example.com");
  });

  it("removes mirrors left by another account or by a sign-out while the app was closed", async () => {
    mocks.api.cloudMirrorList.mockResolvedValue([{ organizationId: "org-1", workspaceId: "ws-1" }]);
    mocks.api.cloudMirrorPurge.mockResolvedValue(1);
    mocks.api.cloudMirrorClaimOwner.mockResolvedValue(0);
    // Signed in as Ada since the app started (claimed once, before each test):
    // the same account reported again asks the native side nothing more.
    await mirror.claimCloudMirrorOwner("ada@example.com");
    await mirror.claimCloudMirrorOwner("ada@example.com");
    expect(mocks.api.cloudMirrorClaimOwner).not.toHaveBeenCalled();
    // Another account is reported without a sign-out in between.
    mocks.api.cloudMirrorClaimOwner.mockResolvedValue(1);
    await mirror.claimCloudMirrorOwner("bob@example.com");
    expect(mocks.api.cloudMirrorClaimOwner).toHaveBeenLastCalledWith("bob@example.com", null);
    // Nobody is signed in at launch: every mirror goes.
    await mirror.claimCloudMirrorOwner(null);
    expect(mocks.api.cloudMirrorPurge.mock.calls).toEqual([["org-1", "ws-1"]]);
  });

  it("counts what the check of the disk took back", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.api.cloudMirrorPublish.mockResolvedValue({ status: status(true, "m1"), diverged: [], divergedTotal: 0, written: 2, removed: 0, takenBack: 2 });
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).skipped?.onDisk).toBe(2);
  });

  it("does not sync on a connection while the owner is not confirmed, and starts once it is", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m0"));
    // A new account is reported and the native claim fails (the disk, a permission).
    mocks.api.cloudMirrorClaimOwner.mockRejectedValueOnce(new Error("could not read the owner"));
    await mirror.claimCloudMirrorOwner("account-b");
    connect();
    await settle();
    expect(mocks.readMirrorManifest).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorPlan).not.toHaveBeenCalled();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");
    expect(mirror.cloudMirrorState(KEY).error).toMatch(/confirm that this mirror belongs/);
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 3);
    expect(mocks.readMirrorManifest).not.toHaveBeenCalled();
    // Turning one on is refused too.
    await expect(mirror.setCloudMirrorEnabled(target, true)).rejects.toThrow(/Sign in/);

    // The account is reported again and the claim succeeds: the workspace that is still connected syncs.
    mocks.api.cloudMirrorClaimOwner.mockResolvedValue(0);
    await mirror.claimCloudMirrorOwner("account-b");
    await settle();
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(1);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
  });

  it("a claim superseded by 'not known' cannot confirm an owner when it resolves later", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m0"));
    mocks.api.cloudMirrorNoteUnreadable.mockResolvedValue(0);
    // A claim for a new account is in flight.
    let answer: (removed: number) => void = () => undefined;
    mocks.api.cloudMirrorClaimOwner.mockImplementationOnce(() => new Promise<number>((resolve) => (answer = resolve)));
    const claim = mirror.claimCloudMirrorOwner("account-b");
    await settle();
    // Then the account stops being known (the session could not be read).
    await mirror.claimCloudMirrorOwner(undefined);
    // The earlier claim resolves: it must not make anything sync.
    answer(0);
    await claim;
    connect();
    await settle();
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 2);
    expect(mocks.readMirrorManifest).not.toHaveBeenCalled();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");
    await expect(mirror.setCloudMirrorEnabled(target, true)).rejects.toThrow(/Sign in/);
  });

  it("tells the native side once per run that the session could not be read, and shows what it removed", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
    // First launches in that state: kept.
    mocks.api.cloudMirrorNoteUnreadable.mockResolvedValue(0);
    await mirror.claimCloudMirrorOwner(undefined);
    await mirror.claimCloudMirrorOwner(undefined);
    expect(mocks.api.cloudMirrorNoteUnreadable).toHaveBeenCalledTimes(1);
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m1");
    // The launch at which the bound is reached: the native side removed them.
    mirror.resetCloudMirrors();
    mocks.api.cloudMirrorNoteUnreadable.mockResolvedValue(1);
    await mirror.claimCloudMirrorOwner(undefined);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("off");
    expect(mirror.cloudMirrorState(KEY).revision).toBeNull();
  });

  it("passes the email only as the old key of an owner file, next to the account id", async () => {
    mocks.api.cloudMirrorClaimOwner.mockResolvedValue(0);
    await mirror.claimCloudMirrorOwner("account-id-of-ada", "ada@example.com");
    expect(mocks.api.cloudMirrorClaimOwner).toHaveBeenLastCalledWith("account-id-of-ada", "ada@example.com");
  });

  it("removes nothing and syncs nothing when it is not known who is signed in", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.api.cloudMirrorList.mockResolvedValue([{ organizationId: "org-1", workspaceId: "ws-1" }]);
    connect();
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
    const scans = mocks.readMirrorManifest.mock.calls.length;
    // The saved session could not be read (a Keychain failure): not a sign-out.
    mocks.api.cloudMirrorNoteUnreadable.mockResolvedValue(0);
    await mirror.claimCloudMirrorOwner(undefined);
    expect(mocks.api.cloudMirrorPurge).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorList).not.toHaveBeenCalled();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m1");
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 3);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(scans);
    // A real sign-out, known for certain, does remove them.
    mocks.api.cloudMirrorPurge.mockResolvedValue(1);
    await mirror.claimCloudMirrorOwner(null);
    expect(mocks.api.cloudMirrorPurge.mock.calls).toEqual([["org-1", "ws-1"]]);
  });

  it("says a runtime from before mirrors cannot be mirrored, and asks it nothing", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    connect(client(["fs/1"]));
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("unsupported");
    expect(mocks.readMirrorManifest).not.toHaveBeenCalled();
  });

  it("turning it on while connected syncs at once; turning it off stops and can remove the copy", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(false));
    connect();
    await settle();
    mocks.api.cloudMirrorEnable.mockResolvedValue(status(true));
    await mirror.setCloudMirrorEnabled(target, true);
    await settle();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");

    mocks.api.cloudMirrorDisable.mockResolvedValue(status(false));
    await mirror.setCloudMirrorEnabled(target, false, { removeFiles: true });
    expect(mocks.api.cloudMirrorDisable).toHaveBeenCalledWith("org-1", "ws-1", true);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("off");
    const scans = mocks.readMirrorManifest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS * 3);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(scans);
  });

  it("uploads local saves, renames, deletes, and mkdirs when user has manage rights", async () => {
    const mutate = vi.fn(async () => ({}));
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage", you: { role: "manager" } },
      mutate,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    mocks.api.cloudSyncScan.mockResolvedValueOnce([]);
    connect(writableClient);
    await settle();
    expect(mirror.cloudMirrorState(KEY).mode).toBe("two-way");
    expect(mocks.api.cloudSyncWatchStart).toHaveBeenCalledWith("org-1", "ws-1");

    // Local watcher fires after a save, rename, mkdir, and delete.
    const ops = [
      { kind: "mkdir", path: "src/sub", queuedAtMs: 1 },
      { kind: "write", path: "src/sub/a.ts", expectedEtag: "etag-old", localEtag: "etag-new", size: 5, queuedAtMs: 2 },
      { kind: "rename", from: "old.ts", to: "new.ts", expectedEtag: "etag-r", queuedAtMs: 3 },
      { kind: "delete", path: "gone.ts", expectedEtag: "etag-d", queuedAtMs: 4 },
    ];
    mocks.api.cloudSyncQueue.mockResolvedValueOnce(ops);
    mocks.api.cloudSyncReadUpload.mockResolvedValueOnce({
      path: "src/sub/a.ts",
      dataB64: btoa("hello"),
      size: 5,
      etag: "etag-new",
      expectedEtag: "etag-old",
    });
    mocks.writeRemoteFile.mockResolvedValueOnce({ path: "src/sub/a.ts", etag: "etag-new", size: 5, version: "v2" });

    mirror.handleCloudSyncQueueChanged({ organizationId: "org-1", workspaceId: "ws-1", pending: 4 });
    await settle();

    expect(mutate).toHaveBeenCalledWith("fs.mkdir", { path: "src/sub" });
    expect(mocks.writeRemoteFile).toHaveBeenCalledWith(writableClient, "src/sub/a.ts", expect.any(Uint8Array), "etag-old");
    expect(mutate).toHaveBeenCalledWith("fs.rename", { from: "old.ts", to: "new.ts" });
    expect(mutate).toHaveBeenCalledWith("fs.delete", { path: "gone.ts" });
    expect(mocks.api.cloudSyncAck).toHaveBeenCalledTimes(4);
    expect(mirror.cloudMirrorState(KEY).pendingUploads).toBe(0);
  });

  it("flushes offline queued edits automatically on reconnect", async () => {
    const mutate = vi.fn(async () => ({}));
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage" },
      mutate,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    const disconnect = connect(writableClient);
    await settle();
    disconnect();
    expect(mirror.cloudMirrorState(KEY).phase).toBe("paused");

    // Edit happens while offline: watcher notifies pending count, nothing uploaded yet.
    mirror.handleCloudSyncQueueChanged({ organizationId: "org-1", workspaceId: "ws-1", pending: 1 });
    expect(mirror.cloudMirrorState(KEY).pendingUploads).toBe(1);
    expect(mocks.writeRemoteFile).not.toHaveBeenCalled();

    // Workspace reconnects: queued edit flushes automatically.
    mocks.api.cloudSyncScan.mockResolvedValueOnce([
      { kind: "write", path: "a.ts", expectedEtag: "etag-1", localEtag: "etag-2", size: 3, queuedAtMs: 10 },
    ]);
    mocks.api.cloudSyncReadUpload.mockResolvedValueOnce({
      path: "a.ts",
      dataB64: btoa("hey"),
      size: 3,
      etag: "etag-2",
      expectedEtag: "etag-1",
    });
    mocks.writeRemoteFile.mockResolvedValueOnce({ path: "a.ts", etag: "etag-2", size: 3, version: "v2" });
    connect(writableClient);
    await settle();

    expect(mocks.writeRemoteFile).toHaveBeenCalledWith(writableClient, "a.ts", expect.any(Uint8Array), "etag-1");
    expect(mirror.cloudMirrorState(KEY).pendingUploads).toBe(0);
  });

  it("keeps viewers strictly one-way with no watcher or uploads", async () => {
    const mutate = vi.fn(async () => ({}));
    const viewerClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "participate", you: { role: "viewer" } },
      mutate,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    connect(viewerClient);
    await settle();

    expect(mirror.cloudMirrorState(KEY).mode).toBe("one-way");
    expect(mocks.api.cloudSyncWatchStart).not.toHaveBeenCalled();
    expect(mocks.api.cloudSyncWatchStop).toHaveBeenCalledWith("org-1", "ws-1");
    mirror.handleCloudSyncQueueChanged({ organizationId: "org-1", workspaceId: "ws-1", pending: 2 });
    await settle();
    expect(mocks.writeRemoteFile).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("pauses conflicted files on expectedEtag refusal (including cloud deletion) while keeping other files syncing", async () => {
    const mutate = vi.fn(async () => ({}));
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage", you: { role: "manager" } },
      mutate,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    connect(writableClient);
    await settle();

    const ops = [
      { kind: "write", path: "gone-in-cloud.ts", expectedEtag: "e1", localEtag: "e-local", size: 5, queuedAtMs: 1 },
      { kind: "write", path: "clean.ts", expectedEtag: "e2", localEtag: "e-clean", size: 4, queuedAtMs: 2 },
    ];
    mocks.api.cloudSyncQueue.mockResolvedValueOnce(ops);
    mocks.api.cloudSyncReadUpload
      .mockResolvedValueOnce({ path: "gone-in-cloud.ts", dataB64: btoa("hello"), size: 5, etag: "e-local", expectedEtag: "e1" })
      .mockResolvedValueOnce({ path: "clean.ts", dataB64: btoa("good"), size: 4, etag: "e-clean", expectedEtag: "e2" });
    mocks.writeRemoteFile
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "conflict" }))
      .mockResolvedValueOnce({ path: "clean.ts", etag: "e-clean", size: 4, version: "v2" });
    mocks.statRemote.mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "not_found" }));
    const recorded = [{
      path: "gone-in-cloud.ts",
      kind: "deleted-in-cloud-edited-here",
      baseEtag: "e1",
      localEtag: "e-local",
      cloudEtag: null,
      cloudVersion: null,
      detectedAtMs: 5,
    }];
    mocks.api.cloudSyncRecordConflict.mockResolvedValueOnce(recorded);

    mirror.handleCloudSyncQueueChanged({ organizationId: "org-1", workspaceId: "ws-1", pending: 2 });
    await settle();

    expect(mocks.api.cloudSyncRecordConflict).toHaveBeenCalledWith("org-1", "ws-1", "gone-in-cloud.ts", "deleted-in-cloud-edited-here", null, null);
    // Clean file still uploaded even though the first file conflicted!
    expect(mocks.writeRemoteFile).toHaveBeenCalledTimes(2);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("conflicts");
    expect(mirror.cloudMirrorState(KEY).conflicts).toEqual(recorded);

    // Resolving with keep-both pushes local and records cloud copy.
    mocks.readRemoteFile.mockResolvedValueOnce({ path: "gone-in-cloud.ts", etag: "ec", bytes: new Uint8Array([99]) });
    mocks.api.cloudSyncReadConflictLocal.mockResolvedValueOnce({ path: "gone-in-cloud.ts", exists: true, binary: false, text: "hello", size: 5, etag: "e-local" });
    mocks.api.cloudSyncReadUpload.mockResolvedValueOnce({ path: "gone-in-cloud.ts", dataB64: btoa("hello"), size: 5, etag: "e-local", expectedEtag: "e1" });
    mocks.writeRemoteFile.mockResolvedValueOnce({ path: "gone-in-cloud.ts", etag: "e-local", size: 5, version: "v3" });
    mocks.api.cloudSyncResolveConflict.mockResolvedValueOnce({ conflicts: [], cloudCopyPath: "gone-in-cloud.ts.cloud" });

    const resolved = await mirror.applyCloudConflictChoices(target, { "gone-in-cloud.ts": "keep-both" });
    expect(resolved.cloudCopies).toEqual(["gone-in-cloud.ts.cloud"]);
    expect(resolved.remaining).toEqual([]);
  });

  it("auto-enables sync for new cloud workspaces when Settings → Advanced → Sync files in new cloud workspaces is on", async () => {
    mocks.prefs.syncFilesInNewCloudWorkspaces = true;
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage" },
      mutate: vi.fn(async () => ({})),
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(false));
    mocks.api.cloudMirrorEnable.mockResolvedValue(status(true));
    connect(writableClient);
    await settle();

    expect(mocks.api.cloudMirrorEnable).toHaveBeenCalledWith("org-1", "ws-1", "ada@example.com");
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
  });

  it("waits for cloudMirrorSetWritable to settle before planning or publishing the initial sync", async () => {
    const order: string[] = [];
    let resolveWritable!: () => void;
    const writableGate = new Promise<void>((resolve) => {
      resolveWritable = resolve;
    });

    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage", you: { role: "manager" } },
      mutate: vi.fn(async () => ({})),
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.api.cloudMirrorSetWritable.mockImplementationOnce(async () => {
      order.push("setWritable:start");
      await writableGate;
      order.push("setWritable:done");
      return status(true);
    });
    mocks.api.cloudMirrorPlan.mockImplementationOnce(async () => {
      order.push("plan");
      return { fetch: ["scripts/dev.sh"], fetchBytes: 12, remove: 0, unchanged: 0, divergedTotal: 0, diverged: [], conflicts: [], refused: {}, upToDate: false };
    });
    mocks.readRemoteFile.mockResolvedValueOnce({ path: "scripts/dev.sh", etag: "e1", bytes: new TextEncoder().encode("#!/bin/sh\n") });
    mocks.api.cloudMirrorPublish.mockImplementationOnce(async () => {
      order.push("publish");
      return { status: status(true, "m1"), diverged: [], divergedTotal: 0, conflicts: [], written: 1, removed: 0, takenBack: 0 };
    });

    connect(writableClient);
    await settle();

    // Until setWritable settles, neither plan nor publish may run.
    expect(order).toEqual(["setWritable:start"]);
    expect(mocks.api.cloudMirrorPlan).not.toHaveBeenCalled();
    expect(mocks.api.cloudMirrorPublish).not.toHaveBeenCalled();

    resolveWritable();
    await settle();

    expect(order).toEqual(["setWritable:start", "setWritable:done", "plan", "publish"]);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
  });

  it("enforces expectedEtag on Keep local and rejects Keep both when a side is missing", async () => {
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage", you: { role: "manager" } },
      mutate: vi.fn(async () => ({})),
    };
    const conflict = {
      path: "src/a.ts",
      kind: "modified-both" as const,
      baseEtag: "e0",
      localEtag: "e-local",
      cloudEtag: "e-cloud",
      cloudVersion: "v2",
      detectedAtMs: 100,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue({ ...status(true, "m1"), conflicts: [conflict] });
    connect(writableClient);
    await settle();

    mocks.api.cloudSyncReadConflictLocal.mockResolvedValueOnce({ path: "src/a.ts", exists: true, binary: false, text: "local", size: 5, etag: "e-local" });
    mocks.api.cloudSyncReadUpload.mockResolvedValueOnce({ path: "src/a.ts", dataB64: btoa("local"), size: 5, etag: "e-local", expectedEtag: "e0" });
    mocks.writeRemoteFile.mockResolvedValueOnce({ path: "src/a.ts", etag: "e-local", size: 5, version: "v3" });
    mocks.api.cloudSyncResolveConflict.mockResolvedValueOnce({ conflicts: [], cloudCopyPath: null });

    await mirror.applyCloudConflictChoices(target, { "src/a.ts": "keep-local" });
    expect(mocks.writeRemoteFile).toHaveBeenCalledWith(writableClient, "src/a.ts", expect.any(Uint8Array), "e-cloud");

    // Reject keep-both when cloud side is missing (not_found).
    mocks.readRemoteFile.mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "not_found" }));
    mocks.api.cloudSyncReadConflictLocal.mockResolvedValueOnce({ path: "src/gone.ts", exists: true, binary: false, text: "local", size: 5, etag: "e-local" });
    await expect(mirror.applyCloudConflictChoices(target, { "src/gone.ts": "keep-both" })).rejects.toThrow(/Keep both requires both/);
  });

  it("sends knownManifestId on steady-state 30s polls and short-circuits notModified: true without planning or fetching", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.readMirrorManifest.mockImplementation(async (_client: unknown, options?: { knownManifestId?: string }) => {
      if (options?.knownManifestId === "m1") {
        return { manifestId: "m1", notModified: true };
      }
      return manifest("m1", ["a.ts", "b.ts"]);
    });

    connect();
    await settle();
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(1);
    expect(mocks.readMirrorManifest.mock.calls[0][1]?.knownManifestId).toBeUndefined();
    expect(mocks.api.cloudMirrorPlan).toHaveBeenCalledTimes(1);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(2);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");

    // 30s steady-state poll passes knownManifestId and short-circuits on notModified: true.
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(2);
    expect(mocks.readMirrorManifest.mock.calls[1][1]?.knownManifestId).toBe("m1");
    expect(mocks.api.cloudMirrorCheck).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudMirrorPlan).toHaveBeenCalledTimes(1);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(2);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
    expect(mirror.cloudMirrorState(KEY).skipped?.secret).toBe(1);
  });

  it("does not advance or trust knownManifestId after a mid-sync failure so retry fetches missing files cleanly", async () => {
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m0"));
    mocks.readMirrorManifest.mockResolvedValue(manifest("m1", ["a.ts", "b.ts"]));
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(["a.ts", "b.ts"]));
    // Drop connection mid-fetch on the second file.
    mocks.readRemoteFile
      .mockResolvedValueOnce({ path: "a.ts", etag: "etag-a.ts", bytes: new Uint8Array([1, 2, 3]) })
      .mockRejectedValueOnce(new Error("connection dropped mid-sync"));

    connect();
    await settle();
    expect(mocks.readMirrorManifest.mock.calls[0][1]?.knownManifestId).toBe("m0");
    expect(mirror.cloudMirrorState(KEY).phase).toBe("failed");
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m0");
    expect(mocks.api.cloudMirrorPublish).not.toHaveBeenCalled();

    // Retry must NOT pass knownManifestId because the previous sync failed mid-way.
    mocks.readRemoteFile.mockImplementation(async (_client: unknown, path: string) => ({
      path,
      etag: `etag-${path}`,
      bytes: new Uint8Array([1, 2, 3]),
    }));
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.readMirrorManifest).toHaveBeenCalledTimes(2);
    expect(mocks.readMirrorManifest.mock.calls[1][1]?.knownManifestId).toBeUndefined();
    expect(mocks.api.cloudMirrorPublish).toHaveBeenCalledTimes(1);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
    expect(mirror.cloudMirrorState(KEY).revision?.manifestId).toBe("m1");

    // Once retry succeeded completely, the next poll resumes sending knownManifestId: "m1".
    mocks.readMirrorManifest.mockResolvedValueOnce({ manifestId: "m1", notModified: true });
    await vi.advanceTimersByTimeAsync(mirror.MIRROR_SCAN_MS);
    expect(mocks.readMirrorManifest.mock.calls[2][1]?.knownManifestId).toBe("m1");
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
  });

  it("downloads plan.fetch files with bounded concurrency (max 8 in flight) and publishes all files", async () => {
    const files = Array.from({ length: 24 }, (_, index) => `src/file-${index}.ts`);
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true));
    mocks.readMirrorManifest.mockResolvedValue(manifest("m-batch", files));
    mocks.api.cloudMirrorPlan.mockResolvedValue(plan(files));
    mocks.api.cloudMirrorPublish.mockResolvedValue({ status: status(true, "m-batch"), diverged: [], divergedTotal: 0, written: files.length, removed: 0, takenBack: 0 });

    let inFlight = 0;
    let peak = 0;
    const resolvers: (() => void)[] = [];
    mocks.readRemoteFile.mockImplementation(async (_client: unknown, path: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      inFlight -= 1;
      return { path, etag: `etag-${path}`, bytes: new Uint8Array([1, 2, 3]) };
    });

    connect();
    await settle();
    // Exactly 8 files should be in flight simultaneously.
    expect(peak).toBe(8);
    expect(inFlight).toBe(8);

    // Drain all waves.
    while (resolvers.length > 0) {
      const batch = resolvers.splice(0, resolvers.length);
      for (const resolve of batch) resolve();
      await settle();
    }

    expect(peak).toBe(8);
    expect(mocks.readRemoteFile).toHaveBeenCalledTimes(24);
    expect(mocks.api.cloudMirrorStage).toHaveBeenCalledTimes(24);
    expect(mocks.api.cloudMirrorPublish).toHaveBeenCalledTimes(1);
    expect(mirror.cloudMirrorState(KEY).phase).toBe("synced");
  });

  it("memoizes ensureRemoteParents (100 files in 5 dirs -> 5 mkdir RPCs) and pipelines flushUploads with bounded concurrency", async () => {
    const mkdirPaths: string[] = [];
    const mutate = vi.fn(async (method: string, params: { path?: string }) => {
      if (method === "fs.mkdir" && params.path) mkdirPaths.push(params.path);
      return {};
    });
    const writableClient = {
      hasCapability: (capability: string) => ["fs/1", "mirror/1"].includes(capability),
      connection: { state: "connected", authority: "manage", you: { role: "manager" } },
      mutate,
    };
    mocks.api.cloudMirrorStatus.mockResolvedValue(status(true, "m1"));
    mocks.readMirrorManifest.mockResolvedValue({ manifestId: "m1", notModified: true });
    connect(writableClient);
    await settle();

    const fileCount = 100;
    const ops = Array.from({ length: fileCount }, (_, index) => ({
      kind: "write" as const,
      path: `dir-${index % 5}/file-${index}.ts`,
      expectedEtag: null,
      localEtag: `etag-${index}`,
      size: 5,
      queuedAtMs: index + 1,
    }));
    mocks.api.cloudSyncQueue.mockResolvedValueOnce(ops);
    mocks.api.cloudSyncReadUpload.mockImplementation(async (_org: string, _ws: string, path: string) => ({
      path,
      dataB64: btoa("hello"),
      size: 5,
      etag: `etag-${path}`,
      expectedEtag: null,
    }));

    let inFlightWrites = 0;
    let peakWrites = 0;
    const writeResolvers: (() => void)[] = [];
    mocks.writeRemoteFile.mockImplementation(async (_client: unknown, path: string) => {
      inFlightWrites += 1;
      peakWrites = Math.max(peakWrites, inFlightWrites);
      await new Promise<void>((resolve) => writeResolvers.push(resolve));
      inFlightWrites -= 1;
      return { path, etag: `etag-${path}`, size: 5, version: "v1" };
    });

    let remaining = fileCount;
    mocks.api.cloudSyncAck.mockImplementation(async () => {
      remaining -= 1;
      return remaining;
    });

    mirror.handleCloudSyncQueueChanged({ organizationId: "org-1", workspaceId: "ws-1", pending: fileCount });
    await settle();

    while (writeResolvers.length > 0) {
      const batch = writeResolvers.splice(0, writeResolvers.length);
      for (const resolve of batch) resolve();
      await settle();
    }

    expect(mkdirPaths).toHaveLength(5);
    expect([...mkdirPaths].sort()).toEqual(["dir-0", "dir-1", "dir-2", "dir-3", "dir-4"]);
    expect(peakWrites).toBe(8);
    expect(mocks.writeRemoteFile).toHaveBeenCalledTimes(fileCount);
    expect(mocks.api.cloudSyncAck).toHaveBeenCalledTimes(fileCount);
    expect(mirror.cloudMirrorState(KEY).pendingUploads).toBe(0);
  });
});
