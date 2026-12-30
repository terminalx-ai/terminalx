import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { isStrictEventAppend, type AgentEvent } from "@terminalx/portable/events";
import type { HostConnection } from "../transport/connection";
import { HostApi, mergeEvents } from "./host-api";
import { cacheEpoch, clearTranscriptCaches, readCache, writeCache, type SyncCursor, type TranscriptCache } from "./transcript-cache";
import { resetLocalStorageKeyCacheForTests } from "./local-crypto";
import { RelayOuterError } from "../transport/relay-client";
import { openTranscriptsOf, retryHaltedTranscript, TranscriptHaltedError, watchTranscript } from "./transcript-sync";
import { startPrefetch } from "./prefetch";

const storage = vi.hoisted(() => new Map<string, string>());
const keychain = vi.hoisted(() => ({ store: new Map<string, string>(), error: null as Error | null }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "client" }));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async (key: string) => {
    if (keychain.error) throw keychain.error;
    return keychain.store.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    if (keychain.error) throw keychain.error;
    keychain.store.set(key, value);
  },
  deleteItemAsync: async (key: string) => { keychain.store.delete(key); },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
  getItem: async (key: string) => storage.get(key) ?? null,
  setItem: async (key: string, value: string) => { storage.set(key, value); },
  removeItem: async (key: string) => { storage.delete(key); },
  getAllKeys: async () => [...storage.keys()],
  multiRemove: async (keys: string[]) => { keys.forEach((key) => storage.delete(key)); },
  multiGet: async (keys: string[]) => keys.map((key) => [key, storage.get(key) ?? null]),
  multiSet: async (pairs: [string, string][]) => { pairs.forEach(([key, value]) => storage.set(key, value)); },
} }));
const event = (seq: number, text = `synthetic ${seq}`): AgentEvent => ({ id: `event-${seq}`, seq, sessionId: "session", tabId: "tab", harness: "codex", ts: "2026-01-01T00:00:00Z", payload: { type: "user_message", text } } as AgentEvent);
const stops: (() => void)[] = [];
const settle = async () => { for (let i = 0; i < 1200; i++) await Promise.resolve(); };

function host(initial = 20, supported = true) {
  let events = Array.from({ length: initial }, (_, i) => event(i + 1));
  let listener: (event: unknown) => void = () => {};
  let ready = () => {};
  let failOffset = -1;
  let afterPage: (() => void) | undefined;
  let path: "direct" | "relay" = "direct";
  let fitted = false;
  // The connection drops with every session.sync in flight, as an oversized page does over Relay (#669).
  let drop: number | null = null;
  const digest = (offset: number) => createHash("sha256").update(JSON.stringify(events.slice(0, offset))).digest("hex");
  const request = vi.fn(async (method: string, params: any = {}): Promise<any> => {
    if (method === "sync.capabilities") return { ok: true, value: supported ? { transcript: 1, conditionalLists: 1 } : {} };
    if (method === "session.tail") return { ok: true, value: { events: events.slice(-20), hasMore: events.length > 20 } };
    if (method !== "session.sync") throw new Error(method);
    if (params.cursor?.offset === failOffset) throw new Error("interrupted");
    if (drop !== null) throw new RelayOuterError(drop, "", false);
    const c = params.cursor as SyncCursor | undefined;
    const reset = !c || c.offset > events.length || digest(c.offset) !== c.digest;
    const start = reset ? Math.max(0, events.length - 20) : c!.offset;
    const end = Math.min(events.length, start + 500);
    const value = { reset, events: events.slice(start, end), cursor: { offset: end, digest: digest(end) }, hasMore: end < events.length, hasEarlier: start > 0 };
    const callback = afterPage; afterPage = undefined; callback?.();
    return { ok: true, value };
  });
  const subscribe = vi.fn((_method, _params, callback) => { listener = callback; ready = () => callback({ subscriptionId: "subscription" }); return () => { listener = () => {}; }; });
  const connection = { request, subscribe, onEvent: () => () => {}, transport: () => path, reassemblesFragments: async () => fitted } as unknown as HostConnection;
  let api = new HostApi(connection);
  const updates: { state: TranscriptCache; replace: boolean }[] = [];
  const error = vi.fn();
  /** What the watchers said of being caught up with the Mac's history, in order (#644). */
  const known: boolean[] = [];
  const start = (connected = true, hostId = "host") => {
    const stop = watchTranscript(api, hostId, "session", "tab", connected, (state, replace) => updates.push({ state, replace }), error, (value) => known.push(value));
    stops.push(stop); return stop;
  };
  return { request, subscribe, updates, error, known, start, restartApi: () => { api = new HostApi(connection); }, ready: () => ready(), live: (e: AgentEvent) => listener({ event: e }), append: (count: number) => { events.push(...Array.from({ length: count }, (_, i) => event(events.length + i + 1))); }, edit: () => { events[events.length - 1] = event(events.length, "reconciled"); }, fail: (offset: number) => { failOffset = offset; }, race: (callback: () => void) => { afterPage = callback; }, path: (next: "direct" | "relay") => { path = next; }, fits: (next: boolean) => { fitted = next; }, drop: (code: number | null) => { drop = code; } };
}

// Clearing the caches also resets the drop counts kept across watchers.
beforeEach(async () => { keychain.error = null; storage.clear(); resetLocalStorageKeyCacheForTests(); await clearTranscriptCaches(); vi.useFakeTimers(); });
afterEach(() => { stops.splice(0).forEach((stop) => stop()); vi.useRealTimers(); });

describe("incremental transcript sync", () => {
  it("cold loads, renders cache offline, and sends only a checkpoint on unchanged restart", async () => {
    const h = host(100); const stop = h.start(); await settle(); stop();
    expect(h.updates.at(-1)!.state.events).toHaveLength(20);
    expect(h.request.mock.calls.map(([method]) => method)).toEqual(["sync.capabilities", "session.sync"]);
    expect(h.subscribe).toHaveBeenCalledTimes(1);
    h.request.mockClear();
    const offline = h.start(false); await settle(); offline();
    expect(h.request).not.toHaveBeenCalled();
    expect(h.updates.at(-1)!.state.events[0].seq).toBe(81);
    h.start(); await settle();
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request.mock.calls[0][1].cursor.offset).toBe(100);
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(100);
    stops.splice(0).forEach((stop) => stop());
    h.restartApi(); h.request.mockClear(); h.start(); await settle();
    expect(h.request.mock.calls.map(([method]) => method)).toEqual(["sync.capabilities", "session.sync"]);
    expect(h.request.mock.calls[1][1].cursor.offset).toBe(100);
  });

  it("drains a gap larger than the old 5000-event cap and resumes interrupted pages", async () => {
    const h = host(20); let stop = h.start(); await settle(); stop();
    h.append(6100); h.fail(520); h.request.mockClear();
    stop = h.start(); await settle(); stop();
    expect(h.error).toHaveBeenCalledTimes(1);
    expect((await readCache("host", "session", "tab")).cursor?.offset).toBe(520);
    h.fail(-1); h.request.mockClear(); h.start(); await settle();
    const offsets = h.request.mock.calls.filter(([m]) => m === "session.sync").map(([, p]) => p.cursor.offset);
    expect(offsets).toEqual([520, 1020, 1520, 2020, 2520, 3020, 3520, 4020, 4520, 5020, 5520, 6020]);
    const cache = await readCache("host", "session", "tab");
    expect(cache.cursor?.offset).toBe(6120);
    expect(cache.events).toHaveLength(500);
    expect(cache.events.at(-1)?.seq).toBe(6120);
    expect(cache.hasEarlier).toBe(true);
  });

  it("repairs subscription setup races and duplicate/out-of-order delivery without advancing from live seq", async () => {
    const h = host();
    h.race(() => h.append(2)); // Snapshot produced before subscription acknowledgement.
    h.start(); await settle();
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(20);
    h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(22);
    h.append(1);
    h.live(event(999999)); h.live(event(22)); h.live(event(23)); h.live(event(22));
    await vi.advanceTimersByTimeAsync(100); await settle();
    const cache = await readCache("host", "session", "tab");
    expect(cache.cursor?.offset).toBe(23);
    expect(cache.events.map((e) => e.seq)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it("replaces stale same-sequence content and clears deleted conversations", async () => {
    const h = host(); const stop = h.start(); await settle(); stop();
    h.edit(); const stop2 = h.start(); await settle(); stop2();
    expect(h.updates.at(-1)!.replace).toBe(true);
    expect(h.updates.at(-1)!.state.events.at(-1)!.payload).toMatchObject({ text: "reconciled" });
    h.request.mockResolvedValueOnce({ ok: true, value: { deleted: true } });
    h.start(); await settle();
    expect((await readCache("host", "session", "tab")).events).toEqual([]);
  });

  it("continues catch-up when events arrive while a page is being read", async () => {
    const h = host(); const stop = h.start(); await settle(); stop();
    h.append(600);
    h.race(() => { h.append(1); h.live(event(621)); });
    h.start(); await settle();
    expect((await readCache("host", "session", "tab")).cursor?.offset).toBe(621);
    expect(h.updates.at(-1)!.state.events.at(-1)?.seq).toBe(621);
  });

  it("reads the first news at once and what follows it closely together, wherever the clock is moved to", async () => {
    const h = host(); h.start(); await settle(); h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    const reads = () => h.request.mock.calls.filter(([method]) => method === "session.sync").length;
    const news = async () => { h.append(1); h.live(event(99)); await vi.advanceTimersByTimeAsync(0); await settle(); };
    await vi.advanceTimersByTimeAsync(1_000); await settle();
    let before = reads();
    await news();
    expect(reads() - before).toBe(1);
    for (let i = 0; i < 5; i++) await news();
    expect(reads() - before).toBe(1);
    await vi.advanceTimersByTimeAsync(100); await settle();
    expect(reads() - before).toBe(2);
    expect(h.updates.at(-1)!.state.events).toHaveLength(26);

    vi.setSystemTime(Date.now() - 3_600_000);
    before = reads();
    await news(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(reads() - before).toBe(1);
  });

  it("does not read again and again while an answer is written", async () => {
    const h = host(); h.start(); await settle(); h.ready(); await vi.advanceTimersByTimeAsync(1_000); await settle();
    const before = h.request.mock.calls.length;
    // Each read finds that more has come meanwhile.
    const more = () => { h.append(1); h.live(event(99)); h.race(more); };
    h.race(more); h.live(event(99));
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(50); await settle(); }
    expect(h.request.mock.calls.length - before).toBeLessThanOrEqual(11);
  });

  it("retries failed capability negotiation and ignores late results after navigation", async () => {
    const h = host();
    h.request.mockRejectedValueOnce(new Error("offline"));
    h.start(); await settle();
    expect(h.error).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_100); await settle();
    expect((await readCache("host", "session", "tab")).cursor?.offset).toBe(20);
    stops.splice(0).forEach((stop) => stop());
    let resolve!: (value: unknown) => void;
    h.request.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const stop = h.start(); await settle(); stop();
    const count = h.updates.length;
    resolve({ ok: true, value: { deleted: true } }); await settle();
    expect(h.updates).toHaveLength(count);
    expect((await readCache("host", "session", "tab")).cursor?.offset).toBe(20);
  });

  it("uses only the supported bounded-tail fields on old hosts", async () => {
    const h = host(100, false); h.start(); await settle();
    expect(h.request.mock.calls.map(([m]) => m)).toEqual(["sync.capabilities", "session.tail"]);
    expect(h.request.mock.calls[1][1]).toEqual({ sessionId: "session", tabId: "tab", limit: 1 });
    expect((await readCache("host", "session", "tab")).cursor).toBeUndefined();
  });

  it("merges an overlapping old-host catch-up but replaces an unverified cache on reconnect", async () => {
    const h = host(100, false); const stop = h.start(); await settle();
    expect(h.updates.at(-1)!.replace).toBe(true);
    // Live envelopes do not decide whether authoritative history was rewritten.
    h.live({ ...event(100), id: "live-100" });
    h.append(2); h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.updates.at(-1)!.replace).toBe(false);
    expect(h.updates.at(-1)!.state.events.at(-1)?.seq).toBe(102);
    stop(); h.start(); await settle();
    expect(h.updates.at(-1)!.replace).toBe(true);
  });

  it.each(["changed overlap", "missing overlap"])("replaces an old-host catch-up with %s", async (kind) => {
    const h = host(100, false); h.start(); await settle();
    if (kind === "changed overlap") h.edit();
    else h.append(20);
    h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.updates.at(-1)!.replace).toBe(true);
    expect(h.updates.at(-1)!.state.events.at(-1)?.seq).toBe(kind === "changed overlap" ? 100 : 120);
  });

  it("does not advance the checkpoint on a malformed or non-contiguous page", async () => {
    const h = host(); const stop = h.start(); await settle(); stop();
    const original = await readCache("host", "session", "tab");
    h.request.mockResolvedValueOnce({ ok: true, value: { events: [event(22)], cursor: { offset: 22, digest: "a".repeat(64) }, reset: false, hasMore: false, hasEarlier: true } });
    h.start(); await settle();
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(await readCache("host", "session", "tab")).toEqual(original);
  });

  it("isolates hosts/tabs and rejects corrupt cache/checkpoints with a bounded cold sync", async () => {
    const h = host(100); const stop = h.start(); await settle(); stop();
    expect((await readCache("other", "session", "tab")).events).toEqual([]);
    expect((await readCache("host", "session", "other")).events).toEqual([]);
    const key = [...storage.keys()][0];
    const raw = storage.get(key)!;
    expect(raw).not.toContain("synthetic");
    storage.set(key, `${raw.slice(0, -2)}X}`);
    expect((await readCache("host", "session", "tab")).cursor).toBeUndefined();
    h.start(); await settle();
    expect(h.updates.at(-1)!.state.events).toHaveLength(20);
    expect(h.updates.at(-1)!.replace).toBe(true);
  });

  it("unpair/sign-out clear scoped data and prevent late writes from resurrecting it", async () => {
    const value = { events: [event(1)], hasEarlier: false };
    await writeCache("host", "session", "tab", value);
    await writeCache("other", "session", "tab", value);
    const epoch = cacheEpoch("host");
    await clearTranscriptCaches("host");
    await writeCache("host", "session", "tab", value, epoch);
    expect((await readCache("host", "session", "tab")).events).toEqual([]);
    expect((await readCache("other", "session", "tab")).events).toHaveLength(1);
    await clearTranscriptCaches(); expect(storage.size).toBe(0);
  });

  it("keeps syncing and draining pages without surfacing an error when Keychain is temporarily locked", async () => {
    keychain.error = new Error("Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed.");
    const h = host(1050);
    h.start(); await settle();
    h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.error).not.toHaveBeenCalled();
    expect(h.updates.at(-1)!.state.events.at(-1)?.seq).toBe(1050);
    expect(h.known).toEqual([true]);

    // Legacy host path (tail + live events) also treats local cache write failures as non-fatal.
    stops.splice(0).forEach((stop) => stop());
    const legacy = host(25, false);
    legacy.start(); await settle();
    legacy.live(event(26)); await settle();
    expect(legacy.error).not.toHaveBeenCalled();
    expect(legacy.updates.at(-1)!.state.events.at(-1)?.seq).toBe(26);

    // Once Keychain unlocks, subsequent updates persist cleanly to disk.
    keychain.error = null;
    stops.splice(0).forEach((stop) => stop());
    const recovered = host(20);
    recovered.start(); await settle();
    expect(recovered.error).not.toHaveBeenCalled();
    expect((await readCache("host", "session", "tab")).cursor?.offset).toBe(20);
  });

  it("preserves strict-append lineage when ChatPane merges watchTranscript's sliding 500-event window", async () => {
    const h = host(520);
    // Track ChatPane's exact merge pattern: replace ? cache.events : mergeEvents(existing, cache.events).
    let paneEvents: AgentEvent[] = [];
    const strictResults: boolean[] = [];
    const stop = watchTranscript(
      new HostApi({ request: h.request, subscribe: h.subscribe, onEvent: () => () => {}, transport: () => "direct", reassemblesFragments: async () => false } as unknown as HostConnection),
      "host",
      "session",
      "tab",
      true,
      (cache, replace, source) => {
        if (source !== "page") return;
        const next = replace ? cache.events : mergeEvents(paneEvents, cache.events);
        if (!replace && paneEvents.length > 0) strictResults.push(isStrictEventAppend(paneEvents, next));
        paneEvents = next;
      },
      h.error,
    );
    stops.push(stop);
    await settle();
    h.ready();
    await vi.advanceTimersByTimeAsync(100);
    await settle();

    // Expand past 500 events so watchTranscript slices to the trailing 500-event window on every tick.
    h.append(500);
    h.live(event(1020));
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    strictResults.length = 0;

    for (let tick = 1; tick <= 5; tick++) {
      h.append(1);
      h.live(event(1020 + tick));
      await vi.advanceTimersByTimeAsync(100);
      await settle();
    }

    expect(paneEvents.at(-1)?.seq).toBe(1025);
    expect(strictResults).toHaveLength(5);
    expect(strictResults.every(Boolean)).toBe(true);
  });
});

// #670: each reconnect started a new watcher that asked for the same page again,
// and the page dropped the connection again, taking every other request with it.
describe("a read that keeps dropping the connection", () => {
  const syncs = (h: ReturnType<typeof host>) => h.request.mock.calls.filter(([method]) => method === "session.sync");
  // One connection: the watcher runs until the connection drops, and the next one starts on the reconnect.
  const connection = async (h: ReturnType<typeof host>, hostId: string) => { h.start(true, hostId); await settle(); stops.splice(0).forEach((stop) => stop()); };

  it("stops asking over the same path after two losses in a row, and says why", async () => {
    const h = host(100); h.path("relay"); h.drop(1001);
    await connection(h, "halt");
    expect(h.error).toHaveBeenLastCalledWith(expect.any(RelayOuterError));
    await connection(h, "halt");
    expect(h.error).toHaveBeenLastCalledWith(expect.any(TranscriptHaltedError));
    expect(h.error.mock.lastCall![0].message).toBe("This conversation is too large to load over Relay; open it on the same Wi-Fi as your computer.");
    h.request.mockClear(); h.error.mockClear();
    // The next reconnect sends nothing, and neither does the poll or a live notification.
    h.start(true, "halt"); await settle();
    h.live(event(101));
    await vi.advanceTimersByTimeAsync(60_000); await settle();
    expect(syncs(h)).toEqual([]);
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(h.error).toHaveBeenLastCalledWith(expect.any(TranscriptHaltedError));
  });

  it("asks again over another path, and counts afresh once a read is answered", async () => {
    const h = host(100); h.path("relay"); h.drop(1001);
    await connection(h, "path"); await connection(h, "path");
    // On the Mac's Wi-Fi the phone connects directly, where the page fits.
    h.path("direct"); h.drop(null); h.request.mockClear();
    await connection(h, "path");
    expect(syncs(h)).toHaveLength(1);
    expect((await readCache("path", "session", "tab")).cursor?.offset).toBe(100);
    // Back on Relay, a single loss is only the first of a new count.
    h.path("relay"); h.append(1); h.drop(1001);
    await connection(h, "path");
    expect(h.error).toHaveBeenLastCalledWith(expect.any(RelayOuterError));
    h.drop(null); h.request.mockClear();
    await connection(h, "path");
    expect(syncs(h)).toHaveLength(1);
  });

  it("says it stopped, without blaming Relay, on a direct connection", async () => {
    const h = host(100); h.path("direct"); h.drop(1006);
    await connection(h, "direct"); await connection(h, "direct");
    expect(h.error.mock.lastCall![0].message).toBe("Loading this conversation dropped the connection to your computer twice, so the phone stopped asking. Retry to ask once more.");
  });

  it("does not blame the page's size on a Mac that sizes its pages to Relay (#669)", async () => {
    const h = host(100); h.path("relay"); h.fits(true); h.drop(1001);
    await connection(h, "fitted"); await connection(h, "fitted");
    expect(h.error).toHaveBeenLastCalledWith(expect.any(TranscriptHaltedError));
    expect(h.error.mock.lastCall![0].message).toBe("Loading this conversation dropped the connection to your computer twice, so the phone stopped asking. Retry to ask once more.");
    h.request.mockClear();
    await connection(h, "fitted");
    expect(syncs(h)).toEqual([]);
  });

  it("sends a halted read once more on Retry, and halts at once if that drops too", async () => {
    const h = host(100); h.path("relay"); h.drop(1001);
    await connection(h, "retry"); await connection(h, "retry");
    retryHaltedTranscript("retry", "session", "tab"); h.request.mockClear();
    await connection(h, "retry");
    expect(syncs(h)).toHaveLength(1);
    expect(h.error).toHaveBeenLastCalledWith(expect.any(TranscriptHaltedError));
    h.request.mockClear();
    await connection(h, "retry");
    expect(syncs(h)).toEqual([]);
    retryHaltedTranscript("retry", "session", "tab"); h.drop(null);
    await connection(h, "retry");
    expect((await readCache("retry", "session", "tab")).cursor?.offset).toBe(100);
  });

  it("halts on the first of the relay's typed too-large closes", async () => {
    const h = host(100); h.path("relay"); h.drop(4413);
    await connection(h, "typed");
    expect(h.error).toHaveBeenLastCalledWith(expect.any(TranscriptHaltedError));
    h.request.mockClear();
    await connection(h, "typed");
    expect(syncs(h)).toEqual([]);
  });

  it("starts the count afresh once the host's transcript caches are cleared", async () => {
    const h = host(100); h.path("relay"); h.drop(1001);
    await connection(h, "cleared"); await connection(h, "cleared");
    await clearTranscriptCaches("cleared"); h.drop(null); h.request.mockClear();
    await connection(h, "cleared");
    expect(syncs(h)).toHaveLength(1);
    expect((await readCache("cleared", "session", "tab")).cursor?.offset).toBe(100);
  });

  it("does not count a read that never went out", async () => {
    const h = host(100); h.path("relay");
    h.request.mockImplementation(async (method: string) => {
      if (method === "sync.capabilities") return { ok: true, value: { transcript: 1 } };
      throw new Error("Host is disconnected");
    });
    for (let i = 0; i < 3; i++) await connection(h, "unsent");
    expect(h.error.mock.calls.every(([cause]) => !(cause instanceof TranscriptHaltedError))).toBe(true);
    expect(syncs(h)).toHaveLength(3);
  });
});

describe("whether the conversation is caught up with the computer's (#644)", () => {
  it("is caught up only by a read to the end of the computer's history that went out after the subscription was confirmed", async () => {
    const h = host();
    // The Mac records more after the first read and before it confirms the subscription.
    h.race(() => h.append(2));
    h.start(); await settle();
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(20);
    // Read to the end, but before the subscription was confirmed: what came in between was not heard.
    expect(h.known).toEqual([]);
    h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(22);
    expect(h.known).toEqual([true]);
  });

  it("is not caught up from a failed read until a later one reaches the end", async () => {
    const h = host(20);
    h.start(); await settle();
    h.ready(); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.known).toEqual([true]);
    h.append(600); h.fail(520);
    h.live(event(620)); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(h.known).toEqual([true, false]);
    h.fail(-1);
    h.live(event(620)); await vi.advanceTimersByTimeAsync(100); await settle();
    expect(h.updates.at(-1)!.state.cursor?.offset).toBe(620);
    expect(h.known).toEqual([true, false, true]);
  });

  it("is never caught up while disconnected: what is kept on the phone says nothing of now", async () => {
    const h = host();
    h.start(false); await settle();
    expect(h.updates.length).toBeGreaterThan(0);
    expect(h.known).toEqual([]);
  });
});

describe("a prefetch while a conversation is open (#1337)", () => {
  it("asks the computer not to send the conversations open on screen, and only those of that Mac", async () => {
    const h = host(20);
    const stop = h.start(false, "host");
    h.start(false, "other");
    expect(openTranscriptsOf("host")).toEqual([{ sessionId: "session", tabId: "tab" }]);
    const request = vi.fn(async (method: string, params?: { enabled?: boolean }) => method === "sync.capabilities"
      ? { ok: true, value: { prefetch: 1, prefetchOpen: 1 } }
      : { ok: true, value: { enabled: params?.enabled } });
    const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
    expect(await startPrefetch(api, "host")).toBe(true);
    expect(request).toHaveBeenLastCalledWith("sync.prefetch", expect.objectContaining({ open: [{ sessionId: "session", tabId: "tab" }] }));
    stop();
    expect(openTranscriptsOf("host")).toEqual([]);
    // Once closed it is named as none open, so the Mac sends its new events (#1381).
    await startPrefetch(api, "host");
    expect(request.mock.lastCall?.[1]).toHaveProperty("open", []);
  });
});
