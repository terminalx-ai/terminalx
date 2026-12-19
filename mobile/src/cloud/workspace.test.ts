import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const waitFor = <T>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) => vi.waitFor(cb, { interval: 1, ...opts });
import { BYPASS_NOT_FROM_PHONE } from "./agent-settings";
import { CloudApiError, type CloudCommand, type CloudWorkspace } from "./api";
import { b64, checkpointAad, unb64, type CheckpointEnvelope, type CommandEnvelope } from "./crypto";
import { NOW, pairingCode, Runtime } from "./fake-runtime";
import { CLOUD_MAX_IMAGE_BYTES, CLOUD_MAX_IMAGES, CloudWorkspaceSession, RESUME_QUIET_MS, STREAM_BATCH_MS } from "./workspace";

const scope = { organizationId: "org-1", workspaceId: "ws-1" };
const key = new Uint8Array(randomBytes(32));
const event = (seq: number, text = `m${seq}`) => ({ id: `e${seq}`, sessionId: "s1", tabId: "t1", harness: "claude", seq, ts: "2026-10-03T00:00:00Z", payload: { type: "status", text } });

function checkpoint(version: number, events: unknown[], fields: { status?: string; tabId?: string; followUps?: { clientCommandId: string; text: string }[] } = {}): CheckpointEnvelope {
  const meta = { tabId: fields.tabId ?? "t1", epoch: 1, version, schemaVersion: 1, keyId: "k1" };
  const body = { v: 1, sessionId: "s1", tabId: meta.tabId, title: "Fix login", harness: "claude", status: fields.status ?? "completed", lastSeq: version, events, truncated: false, pendingPermissions: [], followUps: fields.followUps };
  const iv = new Uint8Array(randomBytes(12));
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(checkpointAad(scope.organizationId, scope.workspaceId, meta.tabId, meta.epoch, meta.version, meta.schemaVersion, meta.keyId));
  const ciphertext = b64(new Uint8Array(Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(body)))), cipher.final(), cipher.getAuthTag()])));
  return { ...meta, iv: b64(iv), ciphertext, sha256: createHash("sha256").update(unb64(ciphertext)).digest("hex") };
}

function harness(options: { state?: string | null; role?: string; canApprove?: boolean; secrets?: Map<string, string>; blobs?: Map<string, string>; checkpoints?: CheckpointEnvelope[] } = {}) {
  let listed: CloudWorkspace | null = options.state === null ? null : ({ id: "ws-1", orgId: "org-1", name: "fix-login", provider: "box", state: options.state ?? "ready", you: { role: options.role ?? "driver", canApprove: options.canApprove ?? false } } as CloudWorkspace);
  const secrets = options.secrets ?? new Map<string, string>();
  const blobs = options.blobs ?? new Map<string, string>();
  const runtimes: Runtime[] = [];
  const posted: CommandEnvelope[] = [];
  const stored = options.checkpoints ?? [];
  const command = (envelope: CommandEnvelope, state = "queued"): CloudCommand => ({ clientCommandId: envelope.clientCommandId, tabId: envelope.tabId, kind: envelope.kind, state, keyId: envelope.keyId, createdAt: 1, updatedAt: 1 });
  const api = {
    open: vi.fn(async () => ({ id: "a1", workspaceId: "ws-1", state: "ready" as const, authority: "participate" as const, expiresAt: NOW + 600_000, pairingCode: pairingCode(), attachTicket: { v: 1 as const, token: "attach-jwt", expiresAt: NOW + 60_000, runtimeGeneration: 3, protocol: "terminalx-workspace-rpc/1" as const } })),
    enqueue: vi.fn(async (_org: string, _ws: string, envelope: CommandEnvelope) => {
      posted.push(envelope);
      return { command: command(envelope), existing: false, wake: listed?.state === "suspended" ? "queued" : "not-needed" };
    }),
    commandStatuses: vi.fn(async (): Promise<CloudCommand[]> => []),
    cancelCommand: vi.fn(async (_org: string, _ws: string, id: string) => command(posted.find((sent) => sent.clientCommandId === id)!, "cancelled")),
    checkpoints: vi.fn(async () => stored.map(({ tabId, epoch, version, schemaVersion, keyId, sha256 }) => ({ tabId, epoch, version, schemaVersion, keyId, sha256 }))),
    checkpoint: vi.fn(async (_org: string, _ws: string, tabId: string, after?: { epoch: number; version: number } | null) => {
      const found = stored.find((entry) => entry.tabId === tabId) ?? null;
      return found && after && found.version <= after.version ? null : found;
    }),
  };
  const nudges = { count: 0 };
  /** The list read again for a send: what it then says, and whether it could be read. */
  const refresh = { calls: 0, state: undefined as string | null | undefined, ok: true };
  let configure: ((runtime: Runtime) => void) | null = null;
  const session = new CloudWorkspaceSession({
    scope,
    api: api as never,
    secrets: { get: async (name) => secrets.get(name) ?? null, set: async (name, value) => void secrets.set(name, value), delete: async (name) => void secrets.delete(name) },
    storage: { getItem: async (name) => blobs.get(name) ?? null, setItem: async (name, value) => void blobs.set(name, value), removeItem: async (name) => void blobs.delete(name) },
    listed: () => listed,
    refreshList: async () => {
      refresh.calls += 1;
      if (refresh.ok && refresh.state !== undefined) listed = refresh.state === null ? null : ({ ...listed!, state: refresh.state } as CloudWorkspace);
      return refresh.ok;
    },
    clientInstallationId: "install-1",
    appVersion: "0.1.0",
    link: {
      now: () => NOW,
      createSocket: (url) => {
        const runtime = new Runtime();
        runtime.url = url;
        runtime.you = { userId: "u-me", role: options.role ?? "driver", canApprove: options.canApprove ?? false };
        runtime.methods = {
          "keys.get": () => ({ currentKeyId: "k1", keys: [{ keyId: "k1", key: b64(key), createdAt: 1, retiredAt: null }] }),
          "session.tabs": () => ({ tabs: [{ sessionId: "s1", tabId: "t1", title: "Fix login", harness: "claude", status: "in_progress", pendingPermissions: [] }] }),
          "session.subscribe": () => ({ subscriptionId: "sub-1", events: [{ cursor: "c2", event: event(2) }], cursor: "c2" }),
          "session.nudge": () => (nudges.count++, {}),
        };
        configure?.(runtime);
        runtimes.push(runtime);
        queueMicrotask(() => runtime.onopen?.());
        return runtime as never;
      },
    },
  });
  return { session, api, posted, runtimes, secrets, blobs, nudges, refresh, list: (state: string | null) => (listed = state === null ? null : ({ ...listed!, state } as CloudWorkspace)), each: (run: (runtime: Runtime) => void) => (configure = run) };
}

const settle = async () => {
  for (let index = 0; index < 40; index++) await Promise.resolve();
};
const connected = (h: ReturnType<typeof harness>) => waitFor(() => expect(h.session.getSnapshot().tabs[0]?.source).toBe("live"));
const tab = (h: ReturnType<typeof harness>) => h.session.getSnapshot().tabs[0];

/** A phone that connected once before, so it holds the workspace key. */
async function keyed() {
  const earlier = harness();
  await earlier.session.start();
  await connected(earlier);
  earlier.session.close();
  return earlier;
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

describe("a cloud workspace on the phone", () => {
  it("connects to a running workspace, takes the key over the encrypted channel, and lists its tabs live", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    const snapshot = h.session.getSnapshot();
    expect(snapshot).toMatchObject({ connection: { state: "connected", authority: "participate" }, role: "driver", canApprove: false, hasKey: true, error: null });
    expect(snapshot.tabs).toMatchObject([{ tabId: "t1", sessionId: "s1", title: "Fix login", status: "in_progress", source: "live" }]);
    // The key is in the secure store only.
    expect(h.secrets.size).toBe(1);
    expect([...h.blobs.values()].join("")).not.toContain(b64(key));
    h.session.close();
  });

  it("streams the tab being looked at, on top of its checkpoint, without repeating events", async () => {
    const h = harness({ checkpoints: [checkpoint(1, [event(1)])] });
    await h.session.start();
    await connected(h);
    const stop = h.session.view("t1");
    await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([1, 2]));
    h.runtimes[0].encrypted({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "c3", event: event(3) } });
    h.runtimes[0].encrypted({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "c3", event: event(3) } });
    h.runtimes[0].encrypted({ event: "session.status", params: { subscriptionId: "sub-1", sessionId: "s1", tabId: "t1", status: "completed" } });
    await waitFor(() => expect(tab(h).status).toBe("completed"));
    expect(tab(h).events.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    stop();
    h.session.close();
  });

  it.each(["suspended", "archived"])("shows a %s workspace from its checkpoints and wakes nothing by looking", async (state) => {
    // An earlier connection left the key on this phone.
    const earlier = harness();
    await earlier.session.start();
    await connected(earlier);
    earlier.session.close();

    const followUps = [{ clientCommandId: "desktop", text: "A waiting message" }];
    const h = harness({ state, secrets: earlier.secrets, checkpoints: [checkpoint(4, [event(3), event(4, "the last answer")], { status: "completed", followUps })] });
    await h.session.start();
    const stop = h.session.view("t1");
    await waitFor(() => expect(tab(h)?.events).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.session.getSnapshot()).toMatchObject({ connection: { state: "suspended" }, role: "driver", hasKey: true });
    expect(tab(h)).toMatchObject({ source: "checkpoint", title: "Fix login", status: "completed", noKey: false, followUps });
    // Only reads were made: no attachment was asked for, nothing was queued, no socket opened.
    expect(h.api.open).not.toHaveBeenCalled();
    expect(h.api.enqueue).not.toHaveBeenCalled();
    expect(h.runtimes).toEqual([]);
    // The transcript is kept encrypted.
    expect([...h.blobs.values()].join("")).not.toContain("the last answer");
    stop();
    h.session.close();
  });

  it("says so when a checkpoint exists but this phone was never handed the key", async () => {
    const h = harness({ state: "suspended", checkpoints: [checkpoint(4, [event(4)])] });
    await h.session.start();
    await waitFor(() => expect(tab(h)).toMatchObject({ noKey: true, events: [] }));
    expect(h.session.getSnapshot().hasKey).toBe(false);
    await expect(h.session.send("t1", "hi", { allowWake: true })).rejects.toMatchObject({ code: "no-key" });
    expect(h.api.enqueue).not.toHaveBeenCalled();
    h.session.close();
  });

  it("sends through the encrypted mailbox and nudges the connected runtime", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    const entry = await h.session.send("t1", "run the tests");
    expect(entry).toMatchObject({ kind: "send", text: "run the tests", state: "queued", wake: "not-needed" });
    expect(h.posted[0]).toMatchObject({ tabId: "t1", kind: "send", keyId: "k1" });
    expect(JSON.stringify(h.posted[0])).not.toContain("run the tests");
    await waitFor(() => expect(h.nudges.count).toBe(1));
    expect(h.session.getSnapshot().outbox).toMatchObject([{ text: "run the tests" }]);
    h.session.close();
  });

  it("does not start a stopped workspace with a message unless the person said so", async () => {
    const earlier = harness();
    await earlier.session.start();
    await connected(earlier);
    earlier.session.close();

    const h = harness({ state: "suspended", secrets: earlier.secrets });
    await h.session.start();
    await expect(h.session.send("t1", "wake up")).rejects.toMatchObject({ code: "would-wake" });
    await expect(h.session.stop("t1")).rejects.toMatchObject({ code: "would-wake" });
    expect(h.api.enqueue).not.toHaveBeenCalled();
    expect((await h.session.send("t1", "wake up", { allowWake: true })).wake).toBe("queued");
    expect(h.api.enqueue).toHaveBeenCalledTimes(1);
    // Still no attachment asked for from here: the list says when it runs.
    expect(h.api.open).not.toHaveBeenCalled();
    h.list("ready");
    h.session.listChanged();
    await connected(h);
    h.session.close();
  });

  it("interrupts the running turn over the live connection, and posts nothing to the mailbox for it", async () => {
    const h = harness();
    const asked: unknown[] = [];
    h.each((runtime) => (runtime.methods["session.interrupt"] = (params) => (asked.push(params), { interrupted: true })));
    await h.session.start();
    await connected(h);
    expect(h.session.getSnapshot().interrupts).toBe(true);
    expect(await h.session.interrupt("t1")).toBe(true);
    expect(asked).toEqual([{ sessionId: "s1", tabId: "t1" }]);
    // Escape is for the turn running now: never a stored command that could reach a later one.
    expect(h.api.enqueue).not.toHaveBeenCalled();
    expect(h.session.getSnapshot().outbox).toEqual([]);
    h.session.close();
  });

  it("offers no interrupt on a runtime from before it, to a viewer, or while not connected", async () => {
    const older = harness();
    older.each((runtime) => (runtime.withheld = ["session/3"]));
    await older.session.start();
    await connected(older);
    expect(older.session.getSnapshot().interrupts).toBe(false);
    await expect(older.session.interrupt("t1")).rejects.toMatchObject({ code: "unavailable" });
    expect(older.runtimes[0].requests.some((request) => request.method === "session.interrupt")).toBe(false);
    // The stop that ends the agent's process is still there.
    expect(await older.session.stop("t1")).toMatchObject({ kind: "stop" });
    older.session.close();

    const viewer = harness({ role: "viewer" });
    await viewer.session.start();
    await connected(viewer);
    await expect(viewer.session.interrupt("t1")).rejects.toMatchObject({ code: "read-only" });
    expect(viewer.runtimes[0].requests.some((request) => request.method === "session.interrupt")).toBe(false);
    viewer.session.close();

    const away = harness();
    await away.session.start();
    await connected(away);
    // Let go of the connection: nothing is sent, and it is not turned into a stop either.
    away.session.pause();
    await expect(away.session.interrupt("t1")).rejects.toMatchObject({ code: "unavailable" });
    expect(away.api.enqueue).not.toHaveBeenCalled();
    away.session.close();
  });

  it("lets a viewer read, and answer a permission request only with the right to approve; a driver without it cannot", async () => {
    const viewer = harness({ role: "viewer" });
    await viewer.session.start();
    await connected(viewer);
    await expect(viewer.session.send("t1", "hi")).rejects.toMatchObject({ code: "read-only" });
    await expect(viewer.session.steer("t1", "hi")).rejects.toMatchObject({ code: "read-only" });
    await expect(viewer.session.stop("t1")).rejects.toMatchObject({ code: "read-only" });
    await expect(viewer.session.decide("t1", { requestId: "r1", optionId: "allow" })).rejects.toMatchObject({ code: "cannot-approve" });
    expect(viewer.api.enqueue).not.toHaveBeenCalled();
    viewer.session.close();

    // The right to approve is its own right: a viewer who has it decides, and still cannot send.
    const approvingViewer = harness({ role: "viewer", canApprove: true });
    await approvingViewer.session.start();
    await connected(approvingViewer);
    expect(await approvingViewer.session.decide("t1", { requestId: "r1", optionId: "allow" })).toMatchObject({ kind: "permission-decision", requestId: "r1", state: "queued" });
    expect(approvingViewer.posted).toMatchObject([{ kind: "permission-decision" }]);
    await expect(approvingViewer.session.send("t1", "hi")).rejects.toMatchObject({ code: "read-only" });
    approvingViewer.session.close();

    const driver = harness({ role: "driver", canApprove: false });
    await driver.session.start();
    await connected(driver);
    await expect(driver.session.decide("t1", { requestId: "r1", optionId: "allow" })).rejects.toMatchObject({ code: "cannot-approve" });
    driver.session.close();

    const approver = harness({ role: "driver", canApprove: true });
    await approver.session.start();
    await connected(approver);
    expect(await approver.session.decide("t1", { requestId: "r1", optionId: "allow" })).toMatchObject({ kind: "permission-decision", requestId: "r1" });
    // #979: an agent's question is answered by the same command, carrying the answers, and by the same right.
    expect(await approver.session.decide("t1", { requestId: "q1", answers: { "Which branch?": "main" } })).toMatchObject({ kind: "permission-decision", requestId: "q1", state: "queued" });
    expect(approver.posted).toHaveLength(2);
    approver.session.close();
  });

  it("holds a message that never left the phone when the workspace is found stopped: opening it posts nothing", async () => {
    // Yesterday: sent while offline, to a running workspace. It stays on the phone.
    const before = harness();
    await before.session.start();
    await connected(before);
    before.api.enqueue.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
    expect(await before.session.send("t1", "written offline")).toMatchObject({ state: "unsent" });
    before.session.close();

    // Today the workspace is stopped, and it is opened only to read.
    const h = harness({ state: "suspended", secrets: before.secrets, blobs: before.blobs });
    await h.session.start();
    const stop = h.session.view("t1");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.api.enqueue).not.toHaveBeenCalled();
    expect(h.api.open).not.toHaveBeenCalled();
    expect(h.session.getSnapshot().outbox).toMatchObject([{ text: "written offline", state: "unsent" }]);
    // Nothing polls for it either.
    expect(h.api.commandStatuses).not.toHaveBeenCalled();

    // Delivering it starts the workspace, so it needs the person's word.
    await expect(h.session.deliverHeld()).rejects.toMatchObject({ code: "would-wake" });
    expect(h.api.enqueue).not.toHaveBeenCalled();
    await h.session.deliverHeld({ allowWake: true });
    expect(h.posted).toHaveLength(1);
    expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "queued", wake: "queued" }]);
    stop();
    h.session.close();
  });

  it("delivers a held message by itself once the workspace is seen running", async () => {
    const before = harness();
    await before.session.start();
    await connected(before);
    before.api.enqueue.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
    await before.session.send("t1", "written offline");
    before.session.close();

    const h = harness({ secrets: before.secrets, blobs: before.blobs });
    await h.session.start();
    await connected(h);
    await waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "queued", wake: "not-needed" }]);
    h.session.close();
  });

  it("does not trust a list that says running when it is not connected: it reads the list again before a send", async () => {
    // The screen has been open a while; the workspace was stopped from a desktop meanwhile.
    const h = harness({ secrets: (await keyed()).secrets });
    h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
    await h.session.start();
    await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("stopped"));
    h.refresh.state = "suspended";
    await expect(h.session.send("t1", "are you there")).rejects.toMatchObject({ code: "would-wake" });
    expect(h.refresh.calls).toBe(1);
    expect(h.api.enqueue).not.toHaveBeenCalled();
    // With the person's word it goes, and starts the workspace.
    expect(await h.session.send("t1", "are you there", { allowWake: true })).toMatchObject({ wake: "queued" });
    h.session.close();
  });

  it("keeps a command on the phone, unposted, when it cannot tell whether the workspace runs", async () => {
    const h = harness({ secrets: (await keyed()).secrets });
    h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_unavailable", null));
    await h.session.start();
    await settle();
    h.refresh.ok = false;
    expect(await h.session.send("t1", "maybe")).toMatchObject({ state: "unsent" });
    expect(h.api.enqueue).not.toHaveBeenCalled();
    // The list is read and says running: now it goes.
    h.refresh.ok = true;
    await vi.advanceTimersByTimeAsync(1_100);
    await waitFor(() => expect(h.posted).toHaveLength(1));
    h.session.close();
  });

  it("says the list should be followed while the workspace changes state or was asked to start", async () => {
    const before = harness();
    await before.session.start();
    await connected(before);
    before.session.close();

    const h = harness({ state: "suspended", secrets: before.secrets });
    await h.session.start();
    expect(h.session.changing).toBe(false);
    await h.session.send("t1", "start", { allowWake: true });
    expect(h.session.changing).toBe(true);
    h.list("resuming");
    expect(h.session.changing).toBe(true);
    h.list("ready");
    expect(h.session.changing).toBe(false);
    h.session.close();
  });

  it("polls and posts nothing from the background, also when the list is read after pausing", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    await h.session.send("t1", "sent");
    // One more, written offline: it stays on the phone.
    h.api.enqueue.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
    await h.session.send("t1", "held");
    h.session.pause();
    const polls = h.api.commandStatuses.mock.calls.length;
    const posts = h.api.enqueue.mock.calls.length;
    // A list read that was on its way finishes after the app went to the background.
    h.session.listChanged();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.api.commandStatuses).toHaveBeenCalledTimes(polls);
    expect(h.api.enqueue).toHaveBeenCalledTimes(posts);
    // Back in the foreground it carries on.
    h.session.resume();
    await connected(h);
    await waitFor(() => expect(h.api.enqueue.mock.calls.length).toBe(posts + 1));
    h.session.close();
  });

  it("does not connect when the app went to the background while it was starting, and connects on return", async () => {
    const h = harness();
    const starting = h.session.start();
    // Backgrounded before start() got past reading the keys and the outbox.
    h.session.pause();
    await starting;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.api.open).not.toHaveBeenCalled();
    expect(h.runtimes).toEqual([]);
    expect(h.session.getSnapshot().connection.state).toBe("idle");
    h.session.resume();
    await connected(h);
    expect(h.api.open).toHaveBeenCalledTimes(1);
    h.session.close();
  });

  it("connects by itself when a pause and a resume both came before it had started", async () => {
    const h = harness();
    h.session.pause();
    h.session.resume();
    await h.session.start();
    await connected(h);
    h.session.close();
  });

  it("posts nothing when the app goes to the background while a poll is reading the list", async () => {
    const before = await keyed();
    const h = harness({ secrets: before.secrets, blobs: before.blobs });
    // Not connected (the API is down for attach), with one message held on the phone.
    h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_unavailable", null));
    await h.session.start();
    h.refresh.ok = false;
    await h.session.send("t1", "held");
    expect(h.api.enqueue).not.toHaveBeenCalled();
    // The next poll's list read is still on its way when pause() lands; it then says "running".
    let finish!: () => void;
    const reading = new Promise<void>((resolve) => (finish = resolve));
    const original = (h.session as unknown as { options: { refreshList: () => Promise<boolean> } }).options;
    original.refreshList = async () => {
      await reading;
      return true;
    };
    await vi.advanceTimersByTimeAsync(1_100);
    h.session.pause();
    finish();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.api.enqueue).not.toHaveBeenCalled();
    expect(h.api.commandStatuses).not.toHaveBeenCalled();
    expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "unsent" }]);
    h.session.close();
  });

  it("looks continuous across a trip to the home screen: no socket is held, and the return shows no reconnect", async () => {
    const h = harness({ checkpoints: [checkpoint(1, [event(1)])] });
    await h.session.start();
    await connected(h);
    const stop = h.session.view("t1");
    await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([1, 2]));
    const seen: string[] = [];
    h.session.subscribe(() => seen.push(h.session.getSnapshot().connection.state));

    h.session.pause();
    // The phone holds no connection in the background and asks nothing...
    expect(h.runtimes[0].readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.api.open).toHaveBeenCalledTimes(1);
    // ...while what is on screen stays as it was: live, with its conversation.
    expect(h.session.getSnapshot().connection.state).toBe("connected");
    expect(tab(h).events).toHaveLength(2);

    h.each((runtime) => (runtime.methods["session.subscribe"] = () => ({ subscriptionId: "sub-2", events: [{ cursor: "c3", event: event(3) }], cursor: "c3" })));
    h.session.resume();
    await waitFor(() => expect(h.runtimes).toHaveLength(2));
    await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([1, 2, 3]));
    // Never anything but "connected" was shown, and what happened meanwhile is there.
    expect(new Set(seen)).toEqual(new Set(["connected"]));
    expect(tab(h).source).toBe("live");
    stop();
    h.session.close();
  });

  it("says it is connecting when the return takes longer than a moment, and says stopped when the workspace stopped meanwhile", async () => {
    const slow = harness();
    await slow.session.start();
    await connected(slow);
    slow.session.pause();
    slow.api.open.mockImplementation(() => new Promise(() => undefined));
    slow.session.resume();
    await vi.advanceTimersByTimeAsync(RESUME_QUIET_MS - 100);
    expect(slow.session.getSnapshot().connection.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(200);
    expect(slow.session.getSnapshot().connection.state).toBe("opening");
    expect(slow.session.getSnapshot().tabs[0].source).toBe("checkpoint");
    slow.session.close();

    const stopped = harness();
    await stopped.session.start();
    await connected(stopped);
    stopped.session.pause();
    stopped.list("suspended");
    stopped.session.resume();
    await vi.advanceTimersByTimeAsync(RESUME_QUIET_MS + 100);
    expect(stopped.session.getSnapshot().connection.state).toBe("suspended");
    // Nothing was asked of the stopped workspace on return.
    expect(stopped.api.open).toHaveBeenCalledTimes(1);
    // And in the quiet moment a send still asks before starting it.
    stopped.session.close();
  });

  it("does not skip the start confirmation in the quiet moment after a return", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    h.session.pause();
    h.refresh.state = "suspended";
    h.api.open.mockImplementation(() => new Promise(() => undefined));
    h.session.resume();
    // Shown as live for a moment, but the workspace was stopped while the app was away.
    expect(h.session.getSnapshot().connection.state).toBe("connected");
    await expect(h.session.send("t1", "still there?")).rejects.toMatchObject({ code: "would-wake" });
    expect(h.api.enqueue).not.toHaveBeenCalled();
    h.session.close();
  });

  it("lets go of the connection in the background and takes it up again in the foreground", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    h.session.pause();
    expect(h.runtimes[0].readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.api.open).toHaveBeenCalledTimes(1);
    h.session.resume();
    await connected(h);
    expect(h.api.open).toHaveBeenCalledTimes(2);
    h.session.close();
  });

  it("refuses to send to a workspace that is not listed for this person or is archived", async () => {
    for (const state of [null, "archived"]) {
      const h = harness({ state, role: "driver" });
      await h.session.start();
      await expect(h.session.send("t1", "hi", { allowWake: true })).rejects.toMatchObject({ code: "unavailable" });
      expect(h.api.enqueue).not.toHaveBeenCalled();
      h.session.close();
    }
  });

  it("keeps what it showed when the connection drops, and catches up after it returns", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    const stop = h.session.view("t1");
    await waitFor(() => expect(tab(h).events).toHaveLength(1));
    h.runtimes[0].drop(1006);
    expect(h.session.getSnapshot().connection.state).toBe("reconnecting");
    expect(tab(h)).toMatchObject({ source: "checkpoint", events: [{ seq: 2 }] });
    h.each((runtime) => (runtime.methods["session.subscribe"] = () => ({ subscriptionId: "sub-2", events: [{ cursor: "c5", event: event(5) }], cursor: "c5" })));
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(h);
    await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([2, 5]));
    stop();
    h.session.close();
  });

  describe("whether a tab's conversation is continuous with the runtime's (#644)", () => {
    it("is so once the live replay is in, not while the connection is down, and again once a resume's replay is in", async () => {
      const h = harness();
      await h.session.start();
      await connected(h);
      // Listed live but not looked at: nothing follows it.
      expect(tab(h).continuous).toBe(false);
      const stop = h.session.view("t1");
      await waitFor(() => expect(tab(h).continuous).toBe(true));
      h.runtimes[0].drop(1006);
      expect(tab(h).continuous).toBe(false);
      // Back: the subscription resumes, and it is caught up again once its replay is in.
      await vi.advanceTimersByTimeAsync(1_000);
      await connected(h);
      await waitFor(() => expect(tab(h).continuous).toBe(true));
      // No longer looked at: nothing follows it from here on.
      stop();
      expect(tab(h).continuous).toBe(false);
      h.session.close();
    });

    it("is not so through a trip to the home screen, though the screen still says connected, until the return's replay is in", async () => {
      const h = harness();
      await h.session.start();
      await connected(h);
      const stop = h.session.view("t1");
      await waitFor(() => expect(tab(h).continuous).toBe(true));
      h.session.pause();
      expect(h.session.getSnapshot().connection.state).toBe("connected");
      expect(tab(h).continuous).toBe(false);
      let answer!: () => void;
      h.each((runtime) => (runtime.methods["session.subscribe"] = () => {
        answer?.();
        return { subscriptionId: "sub-2", events: [{ cursor: "c3", event: event(3) }], cursor: "c3" };
      }));
      const replayed = new Promise<void>((resolve) => { answer = resolve; });
      h.session.resume();
      await replayed;
      await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([2, 3]));
      expect(tab(h).continuous).toBe(true);
      stop();
      h.session.close();
    });

    it("is never so from a checkpoint alone, nor when the live feed is refused", async () => {
      const earlier = await keyed();
      const asleep = harness({ state: "suspended", secrets: earlier.secrets, checkpoints: [checkpoint(2, [event(1), event(2)])] });
      await asleep.session.start();
      const stopAsleep = asleep.session.view("t1");
      await waitFor(() => expect(tab(asleep)?.events).toHaveLength(2));
      expect(tab(asleep).continuous).toBe(false);
      stopAsleep();
      asleep.session.close();

      const refused = harness();
      refused.each((runtime) => delete runtime.methods["session.subscribe"]);
      await refused.session.start();
      await connected(refused);
      const stop = refused.session.view("t1");
      await settle();
      await vi.advanceTimersByTimeAsync(100);
      expect(tab(refused).continuous).toBe(false);
      stop();
      refused.session.close();
    });
  });

  it("follows a sent command until it settles, then stops asking", async () => {
    const h = harness();
    await h.session.start();
    await connected(h);
    await h.session.send("t1", "go");
    h.api.commandStatuses.mockImplementation(async () => [{ clientCommandId: h.posted[0].clientCommandId, tabId: "t1", kind: "send", state: "applied", keyId: "k1", createdAt: 1, updatedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(1_100);
    await waitFor(() => expect(h.session.getSnapshot().outbox[0].state).toBe("applied"));
    const calls = h.api.commandStatuses.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.api.commandStatuses.mock.calls.length).toBe(calls);
    h.session.close();
  });

  it("forgets the key, the outbox and the transcripts when purged", async () => {
    const h = harness({ checkpoints: [checkpoint(1, [event(1)])] });
    await h.session.start();
    await connected(h);
    await h.session.send("t1", "go");
    await waitFor(() => expect(h.blobs.size).toBeGreaterThan(1));
    await h.session.purge();
    expect(h.secrets.size).toBe(0);
    expect(h.blobs.size).toBe(0);
    expect(h.runtimes[0].readyState).toBe(3);
  });

  describe("sharing: presence, notes and the driver lease", () => {
    const alice = { userId: "u-alice", role: "driver", canApprove: false, surfaces: 1, tabId: "t1", activity: "typing", since: 1 };
    const lease = (holderId: string) => ({ tabId: "t1", holderId, acquiredAt: NOW, expiresAt: NOW + 120_000 });

    function shared(options: Parameters<typeof harness>[0] = {}, extra: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
      const h = harness(options);
      const calls: { method: string; params: Record<string, unknown> }[] = [];
      const notes = [{ id: "n1", tabId: "t1", authorId: "u-alice", text: "look at the auth test", createdAt: 5 }];
      h.each((runtime) => {
        const record = (method: string, answer: (params: Record<string, unknown>) => unknown) => (params: Record<string, unknown>) => {
          calls.push({ method, params });
          return answer(params);
        };
        Object.assign(runtime.methods, {
          "collab.state": record("collab.state", () => ({ you: runtime.you, participants: [{ userId: "u-me", role: "driver", canApprove: false, surfaces: 1, tabId: null, activity: "viewing", since: 1 }, alice], leases: [lease("u-alice")] })),
          "presence.update": record("presence.update", () => ({})),
          "notes.list": record("notes.list", () => ({ notes, more: false })),
          "notes.post": record("notes.post", (params) => ({ note: { id: "n2", tabId: params.tabId, authorId: "u-me", text: params.text, createdAt: 9 } })),
          "lease.acquire": record("lease.acquire", () => ({ lease: lease("u-me") })),
          "lease.release": record("lease.release", () => ({})),
          "lease.takeOver": record("lease.takeOver", () => ({ lease: lease("u-me") })),
          ...Object.fromEntries(Object.entries(extra).map(([method, answer]) => [method, record(method, answer)])),
        });
      });
      return { ...h, calls };
    }

    it("shows who is here and who drives, and reports this phone's presence on the tab it shows", async () => {
      const h = shared();
      await h.session.start();
      await connected(h);
      await waitFor(() => expect(h.session.getSnapshot().collab.participants).toHaveLength(2));
      expect(h.session.getSnapshot().collab).toMatchObject({ available: true, userId: "u-me", leases: { t1: { holderId: "u-alice" } } });
      const stop = h.session.view("t1");
      await waitFor(() => expect(h.calls.some((call) => call.method === "presence.update")).toBe(true));
      expect(h.calls.find((call) => call.method === "presence.update")!.params).toEqual({ tabId: "t1", activity: "viewing" });
      // Others' changes arrive as they happen.
      h.runtimes[0].encrypted({ event: "collab.presence", params: { participants: [alice] } });
      h.runtimes[0].encrypted({ event: "collab.lease", params: { tabId: "t1", lease: null } });
      await waitFor(() => expect(h.session.getSnapshot().collab.leases).toEqual({}));
      expect(h.session.getSnapshot().collab.participants).toEqual([alice]);
      stop();
      h.session.close();
    });

    it("reads a tab's notes, posts one, and takes others' as they come, without repeats", async () => {
      const h = shared();
      await h.session.start();
      await connected(h);
      const stop = h.session.view("t1");
      await waitFor(() => expect(h.session.getSnapshot().collab.notes.t1).toHaveLength(1));
      const note = await h.session.postNote("t1", "  on it  ");
      expect(note).toMatchObject({ id: "n2", text: "on it", authorId: "u-me" });
      // A note goes to the runtime, never to the agent's mailbox.
      expect(h.api.enqueue).not.toHaveBeenCalled();
      h.runtimes[0].encrypted({ event: "notes.posted", params: { note: { id: "n2", tabId: "t1", authorId: "u-me", text: "on it", createdAt: 9 } } });
      h.runtimes[0].encrypted({ event: "notes.posted", params: { note: { id: "n3", tabId: "t1", authorId: "u-alice", text: "thanks", createdAt: 12 } } });
      await waitFor(() => expect(h.session.getSnapshot().collab.notes.t1.map((entry) => entry.id)).toEqual(["n1", "n2", "n3"]));
      stop();
      h.session.close();
    });

    it("takes, releases and takes over the wheel through the runtime", async () => {
      const h = shared({ role: "manager", canApprove: true });
      await h.session.start();
      await connected(h);
      await h.session.takeOverWheel("t1");
      expect(h.session.getSnapshot().collab.leases.t1.holderId).toBe("u-me");
      await h.session.releaseWheel("t1");
      expect(h.session.getSnapshot().collab.leases).toEqual({});
      await h.session.takeWheel("t1");
      expect(h.calls.filter((call) => call.method.startsWith("lease.")).map((call) => [call.method, call.params])).toEqual([["lease.takeOver", { tabId: "t1" }], ["lease.release", { tabId: "t1" }], ["lease.acquire", { tabId: "t1" }]]);
      h.session.close();
    });

    it("says it is typing at most every ten seconds and goes back to viewing after a pause", async () => {
      const h = shared();
      await h.session.start();
      await connected(h);
      await waitFor(() => expect(h.session.getSnapshot().collab.available).toBe(true));
      const real = Date.now;
      let clock = 1_000_000;
      Date.now = () => clock;
      try {
        const presence = () => h.calls.filter((call) => call.method === "presence.update").map((call) => call.params.activity);
        h.session.typingIn("t1");
        clock += 2_000;
        h.session.typingIn("t1");
        await waitFor(() => expect(presence()).toEqual(["typing"]));
        await vi.advanceTimersByTimeAsync(4_100);
        await waitFor(() => expect(presence()).toEqual(["typing", "viewing"]));
      } finally {
        Date.now = real;
      }
      h.session.close();
    });

    it("follows a role change made while connected: a viewer who becomes a driver may send", async () => {
      const h = shared({ role: "viewer" });
      await h.session.start();
      await connected(h);
      await expect(h.session.send("t1", "hi")).rejects.toMatchObject({ code: "read-only" });
      h.runtimes[0].you = { userId: "u-me", role: "driver", canApprove: true };
      h.runtimes[0].encrypted({ event: "collab.you", params: { you: { userId: "u-me", role: "driver", canApprove: true } } });
      await waitFor(() => expect(h.session.getSnapshot()).toMatchObject({ role: "driver", canApprove: true }));
      expect(await h.session.send("t1", "hi")).toMatchObject({ kind: "send" });
      h.session.close();
    });

    it("asks nothing of a workspace that is not shared with this person, and says so by its role", async () => {
      const h = shared({ role: "none" });
      h.each((runtime) => {
        runtime.methods["collab.state"] = () => undefined;
        const refuse = vi.fn(() => undefined);
        runtime.methods["keys.get"] = refuse;
        runtime.methods["session.tabs"] = refuse;
        (runtime as unknown as { refuse_: typeof refuse }).refuse_ = refuse;
      });
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("connected"));
      await waitFor(() => expect(h.session.getSnapshot().role).toBe("none"));
      const stop = h.session.view("t1");
      await vi.advanceTimersByTimeAsync(100);
      expect((h.runtimes[0] as unknown as { refuse_: ReturnType<typeof vi.fn> }).refuse_).not.toHaveBeenCalled();
      expect(h.session.getSnapshot()).toMatchObject({ tabs: [], hasKey: false, error: null });
      await expect(h.session.send("t1", "hi")).rejects.toMatchObject({ code: "unavailable" });
      stop();
      h.session.close();
    });

    it("asks for the list again, once, when access is taken away while connected", async () => {
      const refused = vi.fn();
      const h = shared();
      (h.session as unknown as { options: { onRefused: () => void } }).options.onRefused = refused;
      await h.session.start();
      await connected(h);
      // The share was revoked: the runtime closes the connection and the API no longer attaches this person.
      h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
      h.runtimes[0].drop(4403);
      await vi.advanceTimersByTimeAsync(1_000);
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("stopped"));
      expect(refused).toHaveBeenCalledTimes(1);
      // Reading the list again does not start a loop of refusals and refreshes.
      h.session.listChanged();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refused).toHaveBeenCalledTimes(1);
      expect(h.session.getSnapshot().collab).toMatchObject({ available: false, participants: [] });
      h.session.close();
    });

    it("asks nothing until a runtime that just started knows who has access, then asks for the role it gives (#475)", async () => {
      const h = shared({ role: "driver" });
      h.each((runtime) => {
        runtime.you = { userId: "u-me", role: "none", canApprove: false, listed: false };
        runtime.methods["collab.state"] = () => undefined;
      });
      const asked = () => h.runtimes[0].requests.map((request) => (request as { method?: string }).method).filter((method) => method === "keys.get" || method === "session.tabs");
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("connected"));
      await vi.advanceTimersByTimeAsync(100);
      // The runtime would refuse it all: nothing is asked, no refusal is shown, and the banner does not say Live.
      expect(asked()).toEqual([]);
      expect(h.session.getSnapshot()).toMatchObject({ checkingAccess: true, tabs: [], error: null });
      // The member list arrives: the runtime says so, and what the role allows is read.
      h.runtimes[0].you = { userId: "u-me", role: "driver", canApprove: false, listed: true };
      h.runtimes[0].encrypted({ event: "collab.you", params: { you: h.runtimes[0].you } });
      await connected(h);
      expect(asked()).toContain("keys.get");
      expect(h.session.getSnapshot()).toMatchObject({ checkingAccess: false, hasKey: true, role: "driver", tabs: [{ tabId: "t1" }] });
      h.session.close();
    });

    it("reads the list again when the runtime says access was taken away", async () => {
      const h = shared();
      await h.session.start();
      await connected(h);
      h.runtimes[0].you = { userId: "u-me", role: "none", canApprove: false };
      h.runtimes[0].encrypted({ event: "collab.you", params: { you: { userId: "u-me", role: "none", canApprove: false } } });
      await waitFor(() => expect(h.refresh.calls).toBe(1));
      expect(h.session.getSnapshot().role).toBe("none");
      // What was shown is gone from memory, not only hidden.
      await waitFor(() => expect(h.session.getSnapshot().tabs).toEqual([]));
      expect(h.session.getSnapshot().collab).toMatchObject({ participants: [], notes: {}, leases: {} });
      h.session.close();
    });

    it("forgets who is here when the connection drops", async () => {
      const h = shared();
      await h.session.start();
      await connected(h);
      await waitFor(() => expect(h.session.getSnapshot().collab.participants).toHaveLength(2));
      h.runtimes[0].drop(1006);
      expect(h.session.getSnapshot().collab).toMatchObject({ available: false, participants: [], leases: {} });
      await expect(h.session.postNote("t1", "x")).rejects.toMatchObject({ code: "unavailable" });
      h.session.close();
    });
  });

  describe("with a server that takes wake: false (PRO-89)", () => {
    /** The server as it is now, whatever the list says: it refuses `wake: false` unless the workspace runs. */
    const server = (h: ReturnType<typeof harness>, running: () => boolean) => {
      (h.api as unknown as { doNotWake: () => Promise<boolean> }).doNotWake = async () => true;
      h.api.enqueue.mockImplementation((async (_org: string, _ws: string, envelope: CommandEnvelope, options: { wake?: boolean } = {}) => {
        if (options.wake === false && !running()) throw new CloudApiError("cloud_workspace_stopped", 409);
        h.posted.push(envelope);
        return { command: { clientCommandId: envelope.clientCommandId, tabId: envelope.tabId, kind: envelope.kind, state: "queued", keyId: envelope.keyId, createdAt: 1, updatedAt: 1 }, existing: false, wake: running() ? "not-needed" : "queued" };
      }) as never);
    };
    const wakeOptions = (h: ReturnType<typeof harness>) => h.api.enqueue.mock.calls.map((call) => (call as unknown[])[3]);

    it("continues polling submitted commands while attention holds an unsent message", async () => {
      const h = harness();
      server(h, () => true);
      await h.session.start();
      await connected(h);
      const queued = await h.session.send("t1", "submitted");
      await h.session.outbox.enqueue("t1", "send", { text: "held" }, { post: false });
      h.list("attention-required");
      h.runtimes[0].drop(1006);
      h.api.commandStatuses.mockResolvedValue([{ clientCommandId: queued.clientCommandId, tabId: "t1", kind: "send", state: "applied", keyId: "k1", createdAt: 1, updatedAt: 2 }]);
      await h.session["syncOutbox"]();
      expect(h.api.commandStatuses).toHaveBeenCalled();
      expect(h.session.outbox.entries().map((entry) => entry.state)).toEqual(["applied", "unsent"]);
      expect(h.posted).toHaveLength(1);
      h.session.close();
    });

    it("sends without waking when the connected workspace needs attention", async () => {
      const h = harness({ state: "attention-required" });
      server(h, () => true);
      await h.session.start();
      await connected(h);
      await h.session.send("t1", "continue");
      expect(wakeOptions(h)).toEqual([{ wake: false }]);
      h.session.close();
    });

    it("sends to a running workspace with wake: false and reads no list for it", async () => {
      const h = harness();
      server(h, () => true);
      await h.session.start();
      await connected(h);
      expect(await h.session.send("t1", "hello")).toMatchObject({ state: "queued", wake: "not-needed" });
      expect(wakeOptions(h)).toEqual([{ wake: false }]);
      expect(h.refresh.calls).toBe(0);
      h.session.close();
    });

    it("asks before starting a workspace that stopped after the list was read, and stores nothing until the person agrees", async () => {
      const h = harness({ secrets: (await keyed()).secrets });
      // The list still says it runs; it was stopped from elsewhere a moment ago.
      server(h, () => false);
      h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("stopped"));
      h.refresh.state = "suspended";
      const reads = h.refresh.calls;

      await expect(h.session.send("t1", "are you there")).rejects.toMatchObject({ code: "would-wake" });
      await expect(h.session.stop("t1")).rejects.toMatchObject({ code: "would-wake" });
      expect(wakeOptions(h)[0]).toEqual({ wake: false });
      expect(h.posted).toHaveLength(0);
      // Nothing is kept on the phone either, and the list is read again so it catches up.
      expect(h.session.getSnapshot().outbox).toEqual([]);
      expect(h.refresh.calls).toBeGreaterThan(reads);

      expect(await h.session.send("t1", "are you there", { allowWake: true })).toMatchObject({ state: "queued", wake: "queued" });
      expect(wakeOptions(h).at(-1)).toBeUndefined();
      expect(h.posted).toHaveLength(1);
      // The envelope the server refused is the one that goes out: one command id from the first attempt on.
      expect(h.posted[0]).toEqual((h.api.enqueue.mock.calls[0] as unknown[])[2]);
      h.session.close();
    });

    it("asks at once, without a request, for a workspace listed as stopped", async () => {
      const h = harness({ state: "suspended", secrets: (await keyed()).secrets });
      server(h, () => false);
      await h.session.start();
      await expect(h.session.send("t1", "wake up")).rejects.toMatchObject({ code: "would-wake" });
      expect(h.api.enqueue).not.toHaveBeenCalled();
      h.session.close();
    });

    it("keeps a held message held when the workspace stopped meanwhile, and delivers it once the person agrees", async () => {
      const before = harness();
      await before.session.start();
      await connected(before);
      before.api.enqueue.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
      expect(await before.session.send("t1", "written offline")).toMatchObject({ state: "unsent" });
      before.session.close();

      const h = harness({ secrets: before.secrets, blobs: before.blobs });
      server(h, () => false);
      h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("stopped"));
      await expect(h.session.deliverHeld()).rejects.toMatchObject({ code: "would-wake" });
      expect(h.posted).toHaveLength(0);
      expect(wakeOptions(h).every((options) => (options as { wake?: boolean }).wake === false)).toBe(true);
      expect(h.session.getSnapshot().outbox).toMatchObject([{ text: "written offline", state: "unsent" }]);

      await h.session.deliverHeld({ allowWake: true });
      expect(h.posted).toHaveLength(1);
      expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "queued", wake: "queued" }]);
      h.session.close();
    });

    it("asks when the server already holds a message for a workspace that stopped, instead of showing it as sent", async () => {
      const before = harness();
      await before.session.start();
      await connected(before);
      // Stored by the server; the answer was lost.
      before.api.enqueue.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
      expect(await before.session.send("t1", "run the tests")).toMatchObject({ state: "unsent" });
      before.session.close();

      const h = harness({ secrets: before.secrets, blobs: before.blobs });
      (h.api as unknown as { doNotWake: () => Promise<boolean> }).doNotWake = async () => true;
      h.api.enqueue.mockImplementation((async (_org: string, _ws: string, envelope: CommandEnvelope, options: { wake?: boolean } = {}) => {
        h.posted.push(envelope);
        return { command: { clientCommandId: envelope.clientCommandId, tabId: envelope.tabId, kind: envelope.kind, state: "queued", keyId: envelope.keyId, createdAt: 1, updatedAt: 1 }, existing: true, wake: options.wake === false ? "not-requested" : "queued" };
      }) as never);
      h.api.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("stopped"));
      await expect(h.session.deliverHeld()).rejects.toMatchObject({ code: "would-wake" });
      expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "queued", asleep: true }]);
      await h.session.deliverHeld({ allowWake: true });
      expect(h.session.getSnapshot().outbox).toMatchObject([{ state: "queued", wake: "queued", asleep: false }]);
      expect(h.posted.at(-1)).toEqual(h.posted[0]);
      h.session.close();
    });
  });

  describe("streaming batching and lazy checkpoint loading (P-13, P-14)", () => {
    it("batches rapid streamed session.event chunks into a single snapshot publish (P-13)", async () => {
      const h = harness();
      await h.session.start();
      await connected(h);
      const stop = h.session.view("t1");
      await waitFor(() => expect(tab(h).events.map((entry) => entry.seq)).toEqual([2]));

      let publishes = 0;
      const unsub = h.session.subscribe(() => { publishes++; });
      for (let seq = 3; seq <= 12; seq++) {
        h.runtimes[0].encrypted({ event: "session.event", params: { subscriptionId: "sub-1", cursor: `c${seq}`, event: event(seq) } });
      }
      await settle();
      // Events are queued until the batch window elapses.
      expect(publishes).toBe(0);

      await vi.advanceTimersByTimeAsync(STREAM_BATCH_MS);
      expect(publishes).toBe(1);
      expect(tab(h).events.map((entry) => entry.seq)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      unsub();
      stop();
      h.session.close();
    });

    it("loads checkpoints lazily for the active tab first and defers unopened tabs until viewed (P-14)", async () => {
      const earlier = await keyed();
      const h = harness({
        state: "suspended",
        secrets: earlier.secrets,
        checkpoints: [
          checkpoint(2, [event(1), event(2)], { tabId: "t1" }),
          checkpoint(3, [{ ...event(3), tabId: "t2" }], { tabId: "t2" }),
          checkpoint(4, [{ ...event(4), tabId: "t3" }], { tabId: "t3" }),
        ],
      });

      await h.session.start();
      // All 3 tabs are listed immediately, but ONLY active tab t1 had its checkpoint fetched & opened.
      expect(h.session.getSnapshot().tabs.map((entry) => entry.tabId)).toEqual(["t1", "t2", "t3"]);
      expect(h.api.checkpoint).toHaveBeenCalledTimes(1);
      expect(h.api.checkpoint).toHaveBeenCalledWith("org-1", "ws-1", "t1", null);
      expect(h.session.getSnapshot().tabs.find((entry) => entry.tabId === "t1")?.events).toHaveLength(2);
      expect(h.session.getSnapshot().tabs.find((entry) => entry.tabId === "t2")?.events).toHaveLength(0);

      // Viewing t2 lazily loads t2's checkpoint on demand (still not touching t3).
      const stopT2 = h.session.view("t2");
      await waitFor(() => expect(h.session.getSnapshot().tabs.find((entry) => entry.tabId === "t2")?.events).toHaveLength(1));
      expect(h.api.checkpoint).toHaveBeenCalledTimes(2);
      expect(h.api.checkpoint).toHaveBeenLastCalledWith("org-1", "ws-1", "t2", null);
      expect(h.session.getSnapshot().tabs.find((entry) => entry.tabId === "t3")?.events).toHaveLength(0);
      stopT2();
      h.session.close();
    });
  });

  describe("negotiated capabilities on snapshot (PRO-626, PRO-632)", () => {
    it("exposes hasFiles, hasGit, hasTerminal, session controls, and attachments when granted by the runtime", async () => {
      const h = harness();
      h.each((runtime) => {
        runtime.methods["fs.list"] = () => ({ path: "", entries: [] });
        runtime.methods["git.status"] = () => ({ repository: true, files: [] });
      });
      await h.session.start();
      await connected(h);
      expect(h.session.getSnapshot().hasTerminal).toBe(true);
      expect(h.session.getSnapshot().hasDesktop).toBe(true);
      expect(h.session.getSnapshot().capabilities).toEqual({
        hasFiles: true,
        hasGit: true,
        hasTerminal: true,
        hasAgentTerminal: true,
        hasDesktop: true,
        hasSessionControls: true,
        hasAttachments: true,
        hasFileAttachments: true,
      });
      expect(await h.session.client.call("fs.list", {})).toEqual({ path: "", entries: [] });
      expect(await h.session.client.call("git.status", {})).toEqual({ repository: true, files: [] });
      // Dropping the live connection clears granted capabilities immediately.
      h.runtimes[0].drop(1006);
      await waitFor(() => expect(h.session.getSnapshot().connection.state).toBe("reconnecting"));
      expect(h.session.getSnapshot().hasTerminal).toBe(false);
      expect(h.session.getSnapshot().hasDesktop).toBe(false);
      expect(h.session.getSnapshot().capabilities).toEqual({
        hasFiles: false,
        hasGit: false,
        hasTerminal: false,
        hasAgentTerminal: false,
        hasDesktop: false,
        hasSessionControls: false,
        hasAttachments: false,
        hasFileAttachments: false,
      });
      h.session.close();
    });

    it("degrades gracefully when an older runtime omits fs/1, git/1, pty/1, or session/4", async () => {
      const older = harness();
      older.each((runtime) => (runtime.withheld = ["fs/1", "git/1", "pty/1", "pty/2", "agent-pty/1", "session/4", "composer/3", "composer/4"]));
      await older.session.start();
      await connected(older);
      expect(older.session.getSnapshot().hasTerminal).toBe(false);
      expect(older.session.getSnapshot().capabilities).toMatchObject({ hasFiles: false, hasGit: false, hasTerminal: false, hasSessionControls: false, hasAttachments: false });
      older.session.close();

      const gitOnly = harness();
      gitOnly.each((runtime) => (runtime.withheld = ["fs/1", "pty/1"]));
      await gitOnly.session.start();
      await connected(gitOnly);
      expect(gitOnly.session.getSnapshot().hasTerminal).toBe(false);
      expect(gitOnly.session.getSnapshot().capabilities).toMatchObject({ hasFiles: false, hasGit: true, hasTerminal: false });
      gitOnly.session.close();

      const suspended = harness({ state: "suspended" });
      await suspended.session.start();
      expect(suspended.session.getSnapshot().hasTerminal).toBe(false);
      expect(suspended.session.getSnapshot().capabilities).toMatchObject({ hasFiles: false, hasGit: false, hasTerminal: false });
      suspended.session.close();
    });
  });

  describe("live model/effort/mode controls, terminal plumbing, and image attachments (PRO-632)", () => {
    it("switches model, effort, and non-Bypass mode live and strictly rejects Bypass locally", async () => {
      const h = harness({ role: "manager", canApprove: true });
      const seen: { method: string; params: Record<string, unknown> }[] = [];
      h.each((runtime) => {
        for (const method of ["session.setModel", "session.setEffort", "session.setMode"] as const) {
          runtime.methods[method] = (params) => {
            seen.push({ method, params });
            return {
              tab: {
                sessionId: "s1",
                tabId: "t1",
                title: "Fix login",
                harness: "claude",
                model: String(params.model ?? "opus"),
                effort: (params.effort as string | null | undefined) ?? null,
                permissionMode: String(params.mode ?? "plan"),
                status: "idle",
                process: "running",
                pendingPermissions: [],
                followUps: [],
                lastSeq: 1,
                created: "",
                modified: "",
              },
            };
          };
        }
      });
      await h.session.start();
      await connected(h);

      await h.session.setModel("t1", "opus");
      await h.session.setEffort("t1", "high");
      await h.session.setEffort("t1", null);
      await h.session.setMode("t1", "plan");

      expect(
        seen.map((entry) => [
          entry.method,
          "effort" in entry.params ? entry.params.effort : entry.params.model ?? entry.params.mode,
        ]),
      ).toEqual([
        ["session.setModel", "opus"],
        ["session.setEffort", "high"],
        ["session.setEffort", null],
        ["session.setMode", "plan"],
      ]);
      expect(tab(h).settings).toEqual({ agent: "claude", model: "opus", effort: null, mode: "plan" });

      // Bypass mode is rejected locally before any RPC is sent (preserving BYPASS_NOT_FROM_PHONE).
      const beforeBypass = seen.length;
      await expect(h.session.setMode("t1", "bypassPermissions")).rejects.toMatchObject({ code: "bypass-not-allowed", message: BYPASS_NOT_FROM_PHONE });
      await expect(h.session.setMode("t1", "bypass")).rejects.toMatchObject({ code: "bypass-not-allowed", message: BYPASS_NOT_FROM_PHONE });
      expect(seen).toHaveLength(beforeBypass);
      h.session.close();

      // Viewers are refused read-only, and older runtimes without session/4 fail unavailable.
      const viewer = harness({ role: "viewer" });
      await viewer.session.start();
      await connected(viewer);
      await expect(viewer.session.setModel("t1", "opus")).rejects.toMatchObject({ code: "read-only" });
      await expect(viewer.session.setEffort("t1", "low")).rejects.toMatchObject({ code: "read-only" });
      await expect(viewer.session.setMode("t1", "plan")).rejects.toMatchObject({ code: "read-only" });
      viewer.session.close();

      const older = harness({ role: "manager", canApprove: true });
      older.each((runtime) => (runtime.withheld = ["session/4"]));
      await older.session.start();
      await connected(older);
      await expect(older.session.setModel("t1", "opus")).rejects.toMatchObject({ code: "unavailable" });
      older.session.close();
    });

    it("subscribes, opens, writes, resizes, and releases the agent tab terminal while keeping viewers read-only", async () => {
      const h = harness({ role: "manager", canApprove: true });
      const written: string[] = [];
      let released = false;
      h.each((runtime) => {
        runtime.methods["collab.state"] = () => ({
          you: { userId: "u-me", role: "manager", canApprove: true, listed: true },
          participants: [],
          leases: [{ tabId: "t1", holderId: "u-me", acquiredAt: NOW, expiresAt: NOW + 120_000 }],
        });
        runtime.methods["lease.release"] = () => ((released = true), {});
        runtime.methods["pty.list"] = () => ({ epoch: "e1", terminals: [] });
        runtime.methods["pty.attach"] = (params) => ({
          ptyId: params.ptyId,
          epoch: "e1",
          cols: 80,
          rows: 24,
          control: "you",
          controllerId: "u-me",
          subscriptionId: "pty-sub-1",
          offset: 0,
          end: 5,
          replayEnd: 5,
          data: btoa("hello"),
          truncated: false,
        });
        runtime.methods["pty.control"] = (params) => ({ ptyId: params.ptyId, epoch: "e1", cols: params.cols ?? 80, rows: params.rows ?? 24, control: "you", controllerId: "u-me" });
        runtime.methods["pty.write"] = (params) => (written.push(String(params.data)), { applied: true, seq: params.seq });
        runtime.methods["pty.resize"] = (params) => ({ cols: params.cols, rows: params.rows });
        runtime.methods["pty.detach"] = () => ({});
      });
      await h.session.start();
      await connected(h);

      const chunks: string[] = [];
      const attachment = await h.session.subscribeTerminal({ tabId: "t1" }, {
        onData: (bytes) => chunks.push(new TextDecoder().decode(bytes)),
      });
      expect(chunks).toEqual(["hello"]);
      expect((await h.session.openTerminal({ tabId: "t1" }, { cols: 72, rows: 22, start: true })).cols).toBe(72);
      await h.session.sendTerminalInput({ tabId: "t1" }, "ls\n");
      expect(written).toEqual(["ls\n"]);
      expect(await h.session.resizeTerminal({ tabId: "t1" }, 60, 18)).toEqual({ cols: 60, rows: 18 });
      await h.session.releaseTerminal({ tabId: "t1" }, attachment);
      expect(released).toBe(true);
      h.session.close();

      // Viewers can observe (subscribeTerminal), but cannot open/write/resize.
      const viewer = harness({ role: "viewer" });
      viewer.each((runtime) => {
        runtime.methods["pty.attach"] = (params) => ({
          ptyId: params.ptyId,
          epoch: "e1",
          cols: 80,
          rows: 24,
          control: "other",
          subscriptionId: "pty-sub-v",
          offset: 0,
          end: 0,
          replayEnd: 0,
          data: "",
          truncated: false,
        });
        runtime.methods["pty.detach"] = () => ({});
      });
      await viewer.session.start();
      await connected(viewer);
      const observed = await viewer.session.subscribeTerminal({ tabId: "t1" }, { onData: () => undefined });
      await expect(viewer.session.openTerminal({ tabId: "t1" })).rejects.toMatchObject({ code: "read-only" });
      await expect(viewer.session.sendTerminalInput({ tabId: "t1" }, "x")).rejects.toMatchObject({ code: "read-only" });
      await expect(viewer.session.resizeTerminal({ tabId: "t1" }, 80, 24)).rejects.toMatchObject({ code: "read-only" });
      observed.detach();
      viewer.session.close();

      // A stopped workspace never wakes passively when opening a terminal.
      const stopped = harness({ state: "suspended", role: "manager" });
      await stopped.session.start();
      await expect(stopped.session.openTerminal({ tabId: "t1" })).rejects.toMatchObject({ code: "would-wake" });
      expect(stopped.api.open).not.toHaveBeenCalled();
      stopped.session.close();
    });

    it("uploads prompt images via session.attach when live and surfaces offline 64 KB guidance when stopped", async () => {
      const h = harness({ role: "driver" });
      const parts: Record<string, unknown>[] = [];
      h.each((runtime) => {
        runtime.methods["session.attach"] = (params) => {
          parts.push(params);
          return { attachmentId: params.attachmentId, size: 8, complete: params.last };
        };
      });
      await h.session.start();
      await connected(h);

      const png = btoa("\x89PNG\r\n\x1a\n");
      const entry = await h.session.send("t1", "Look at this screenshot", {
        images: [{ id: "attach-0001", data: png, mediaType: "image/png", name: "screen.png" }],
      });
      expect(entry.state).toBe("queued");
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ sessionId: "s1", tabId: "t1", attachmentId: "attach-0001", mediaType: "image/png", name: "screen.png", offset: 0, data: png, last: true });

      // Invalid MIME type, oversized image (>5 MB), and >8 images are rejected before upload.
      await expect(h.session.send("t1", "bad", { images: [{ data: png, mediaType: "text/plain", name: "note.txt" }] })).rejects.toMatchObject({ code: "attachment-invalid" });
      const oversized = "A".repeat(Math.ceil(((CLOUD_MAX_IMAGE_BYTES + 3) * 4) / 3));
      await expect(h.session.send("t1", "huge", { images: [{ data: oversized, mediaType: "image/png", name: "big.png" }] })).rejects.toMatchObject({ code: "attachment-too-large" });
      const tooMany = Array.from({ length: CLOUD_MAX_IMAGES + 1 }, (_, i) => ({ id: `attach-many-${i}`, data: png, mediaType: "image/png" }));
      await expect(h.session.send("t1", "many", { images: tooMany })).rejects.toMatchObject({ code: "too-many-attachments" });
      h.session.close();

      // Stopped workspace: clear 64 KB offline mailbox guidance, nothing posted or woken.
      const prev = await keyed();
      const stopped = harness({ state: "suspended", secrets: prev.secrets });
      await stopped.session.start();
      const check = stopped.session.validateOfflineAttachments("check", [{ data: png, mediaType: "image/png" }]);
      expect(check.fits).toBe(false);
      expect(check.guidance).toContain("64 KB");
      await expect(stopped.session.send("t1", "check", { images: [{ data: png, mediaType: "image/png" }] })).rejects.toMatchObject({ code: "attachment-too-large" });
      expect(stopped.api.enqueue).not.toHaveBeenCalled();
      stopped.session.close();
    });
  });
});
