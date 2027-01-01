// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import { showConversation } from "./conversation-state";
import {
  connectPendingSends,
  flushPendingSends,
  forgetPendingSends,
  isPendingSendConfirmed,
  loadPendingSends,
  pendingSendRows,
  reconcilePendingSends,
  savePendingSends,
  unsentIdOfRow,
  usePendingSends,
  type PendingQueuedSend,
} from "./pending-sends";

const storage = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...storage.keys()]),
  },
}));

const NO_QUEUE: never[] = [];

describe("Durable mobile pending-sends outbox", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    storage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it("persists queued sends, reconciles confirmed events, and formats offline rows", async () => {
    const entry: PendingQueuedSend = {
      id: "msg-123",
      text: "Please run the mobile tests too",
      inputs: [],
      createdAt: Date.parse("2026-12-13T10:00:00.000Z"),
    };
    await savePendingSends("host:s1:t1", [entry]);
    const loaded = await loadPendingSends("host:s1:t1", entry.createdAt + 1_000);
    expect(loaded).toEqual([entry]);

    const offlineRows = pendingSendRows(loaded, [], false);
    expect(offlineRows).toHaveLength(1);
    expect(offlineRows[0]!.kind === "turn" && offlineRows[0]!.row.kind === "prompt" && offlineRows[0]!.row.note).toContain(
      "Will resend automatically when reconnected",
    );

    const confirmedEvent = {
      seq: 42,
      ts: "2026-12-13T10:00:05.000Z",
      payload: { type: "user_message", text: "Please run the mobile tests too", promptRequestId: "msg-123" },
    } as unknown as AgentEvent;
    expect(isPendingSendConfirmed(entry, [confirmedEvent])).toBe(true);
    expect(reconcilePendingSends(loaded, [confirmedEvent])).toEqual([]);
  });

  it("automatically resends persisted queued messages with the same clientMessageId after a disconnect/reconnect", async () => {
    const resend = vi.fn(async (_item: PendingQueuedSend) => ({ sent: true as const, queued: false }));
    let api!: ReturnType<typeof usePendingSends>;

    function Harness({ connected, epoch, events }: { connected: boolean; epoch: number; events: AgentEvent[] }) {
      api = usePendingSends({
        stateKey: "host:s2:t2",
        connected,
        epoch,
        events,
        serverQueue: [],
        resend,
      });
      return null;
    }

    // 1. Connected: user sends a follow-up that the Mac queued (`queued: true`).
    await act(async () => { root.render(<Harness connected={true} epoch={1} events={[]} />); });
    await act(async () => {
      await api.recordQueued({ id: "cid-reconnect-1", text: "Steer after reconnect", inputs: [], createdAt: Date.now() });
    });
    // Must NOT redundantly resend on the same connection.
    expect(resend).not.toHaveBeenCalled();
    expect(api.pendingSends).toHaveLength(1);

    // 2. Connection drops (Mac drops its ephemeral queue on socket close).
    await act(async () => { root.render(<Harness connected={false} epoch={1} events={[]} />); });
    expect(resend).not.toHaveBeenCalled();

    // 3. Connection returns (epoch 2): outbox resends idempotently with the same id and clears on non-queued ack!
    await act(async () => { root.render(<Harness connected={true} epoch={2} events={[]} />); });
    await vi.waitFor(() => expect(resend).toHaveBeenCalledTimes(1));
    expect(resend).toHaveBeenCalledWith(expect.objectContaining({ id: "cid-reconnect-1", text: "Steer after reconnect" }));
    await vi.waitFor(() => expect(api.pendingSends).toHaveLength(0));
  });

  type Props = { connected: boolean; epoch: number; events: AgentEvent[] };
  const NOTHING: AgentEvent[] = [];

  /** Two saved messages, resent one after the other after a reconnect; `during` runs while the first is on its way. */
  async function reconnectWithTwo(during: (rerender: (props: Props) => Promise<void>) => Promise<void>) {
    let api!: ReturnType<typeof usePendingSends>;
    const releases: (() => void)[] = [];
    const resend = vi.fn((_item: PendingQueuedSend) => new Promise<{ sent: true; queued: boolean }>((resolve) => {
      releases.push(() => resolve({ sent: true, queued: false }));
    }));
    function Harness(props: Props) {
      api = usePendingSends({ stateKey: "host:s3:t3", serverQueue: NO_QUEUE, resend, ...props });
      return null;
    }
    const rerender = async (props: Props) => { await act(async () => { root.render(<Harness {...props} />); }); };
    await rerender({ connected: true, epoch: 1, events: NOTHING });
    await act(async () => {
      await api.recordQueued({ id: "first", text: "Run the tests", inputs: [], createdAt: Date.now() });
      await api.recordQueued({ id: "second", text: "Then open a pull request", inputs: [], createdAt: Date.now() });
    });
    await rerender({ connected: false, epoch: 1, events: NOTHING });
    await rerender({ connected: true, epoch: 2, events: NOTHING });
    expect(resend).toHaveBeenCalledTimes(1);
    await during(rerender);
    for (let at = 0; at < releases.length; at++) await act(async () => { releases[at]!(); });
    return { sent: resend.mock.calls.map(([item]) => item.id), left: api.pendingSends.map((item) => item.id) };
  }

  it("resends every saved message when the agent writes while the first one is on its way", async () => {
    const reply = { seq: 9, ts: new Date().toISOString(), payload: { type: "assistant_text", text: "Working on it" } } as unknown as AgentEvent;
    expect(await reconnectWithTwo((rerender) => rerender({ connected: true, epoch: 2, events: [reply] }))).toEqual({ sent: ["first", "second"], left: [] });
  });

  it("goes on with the next saved message when the connection was replaced while the first one was on its way", async () => {
    expect(await reconnectWithTwo((rerender) => rerender({ connected: true, epoch: 3, events: NOTHING }))).toEqual({ sent: ["first", "second"], left: [] });
  });

  it("sends nothing more once the connection is lost in between, and keeps the rest", async () => {
    expect(await reconnectWithTwo((rerender) => rerender({ connected: false, epoch: 2, events: NOTHING }))).toEqual({ sent: ["first"], left: ["second"] });
  });

  it("names a message again that the computer still shows in its queue: that copy belongs to the lost connection", async () => {
    const resend = vi.fn(async (_item: PendingQueuedSend) => ({ sent: true as const, queued: true }));
    const queue = [{ id: "01", text: "Run the tests", fromPhone: true }];
    let api!: ReturnType<typeof usePendingSends>;
    function Harness({ connected, epoch }: { connected: boolean; epoch: number }) {
      api = usePendingSends({ stateKey: "host:s4:t4", connected, epoch, events: NOTHING, serverQueue: queue, resend });
      return null;
    }
    await act(async () => { root.render(<Harness connected epoch={1} />); });
    await act(async () => { await api.recordQueued({ id: "first", text: "Run the tests", inputs: [], createdAt: Date.now() }); });
    await act(async () => { root.render(<Harness connected={false} epoch={1} />); });
    await act(async () => { root.render(<Harness connected epoch={2} />); });
    expect(resend.mock.calls.map(([item]) => item.id)).toEqual(["first"]);
    expect(api.pendingSends).toHaveLength(1);
  });

  /** One saved message, a reconnect, and a transcript that starts after it; `found` is what the whole transcript says. */
  async function reconnectBehind(found: boolean | "unknown", loadedSeq = 900) {
    let api!: ReturnType<typeof usePendingSends>;
    const resend = vi.fn(async (_item: PendingQueuedSend) => ({ sent: true as const, queued: true }));
    const delivered = vi.fn(async (_item: PendingQueuedSend) => found);
    const newest = [{ seq: loadedSeq, ts: new Date().toISOString(), payload: { type: "assistant_text", text: "Much later" } } as unknown as AgentEvent];
    function Harness({ connected, epoch }: { connected: boolean; epoch: number }) {
      api = usePendingSends({ stateKey: "host:s5:t5", connected, epoch, events: newest, serverQueue: NO_QUEUE, resend, delivered });
      return null;
    }
    await act(async () => { root.render(<Harness connected epoch={1} />); });
    await act(async () => { await api.recordQueued({ id: "one", text: "Run the tests", inputs: [], createdAt: Date.now(), afterSeq: 12 }); });
    await act(async () => { root.render(<Harness connected={false} epoch={1} />); });
    await act(async () => { root.render(<Harness connected epoch={2} />); });
    expect(delivered).toHaveBeenCalledTimes(1);
    return { sent: resend.mock.calls.length, left: api.pendingSends.map((item) => item.problem ?? "waiting") };
  }

  it("does not send a message again that the agent got before the events the open chat has loaded", async () => {
    expect(await reconnectBehind(true)).toEqual({ sent: 0, left: [] });
  });

  it("sends it when the whole transcript does not have it, and says so when that cannot be told", async () => {
    expect(await reconnectBehind(false)).toEqual({ sent: 1, left: ["waiting"] });
    await act(async () => { root.render(null); });
    storage.clear();
    expect(await reconnectBehind("unknown")).toEqual({ sent: 0, left: ["unconfirmed"] });
  });

  it("asks the computer when the chat was reset to before the message, instead of sending it into the reset chat", async () => {
    expect(await reconnectBehind("unknown", 3)).toEqual({ sent: 0, left: ["unconfirmed"] });
  });

  it("does not take an equal message from before for the one that still waits", () => {
    const now = Date.now();
    const said = (seq: number) => ({ seq, ts: new Date(now).toISOString(), payload: { type: "user_message", text: "continue" } }) as unknown as AgentEvent;
    const second: PendingQueuedSend = { id: "second", text: "continue", inputs: [], createdAt: now, afterSeq: 7 };
    expect(reconcilePendingSends([second], [said(7)])).toEqual([second]);
    expect(reconcilePendingSends([second], [said(7), said(9)])).toEqual([]);
  });

  it("says that a message is kept only while the app is open when the device could not save it", async () => {
    const { default: device } = await import("@react-native-async-storage/async-storage");
    vi.mocked(device.setItem).mockRejectedValueOnce(new Error("full"));
    let api!: ReturnType<typeof usePendingSends>;
    function Harness() {
      api = usePendingSends({ stateKey: "host:s6:t6", connected: true, epoch: 1, events: NOTHING, serverQueue: NO_QUEUE, resend: async () => ({ sent: true }) });
      return null;
    }
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await api.recordQueued({ id: "one", text: "Run the tests", inputs: [], createdAt: Date.now() }); });
    const [row] = pendingSendRows(api.pendingSends, [], false);
    expect(row?.kind === "turn" && row.row.kind === "prompt" && row.row.note).toContain("could not save");
  });

  describe("without the conversation on screen", () => {
    const key = (host: string, tab: string) => JSON.stringify([host, "s", tab]);
    const entry = (id: string): PendingQueuedSend => ({ id, text: `Message ${id}`, inputs: [], createdAt: Date.now() });
    const kept = async (host: string, tab: string) => (await loadPendingSends(key(host, tab))).map((item) => item.id);

    it("sends what was saved for the computer it connected to, in order, and forgets what the agent has", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a"), entry("b")]);
      await savePendingSends(key("other", "t1"), [entry("c")]);
      const send = vi.fn(async (_tab: string, item: PendingQueuedSend) => ({ sent: true as const, queued: item.id === "b" }));
      await flushPendingSends("desk", send);
      expect(send.mock.calls.map(([tab, item]) => [tab, item.id])).toEqual([["t1", "a"], ["t1", "b"]]);
      // Queued behind the agent's turn once more: kept until the agent has it.
      expect(await kept("desk", "t1")).toEqual(["b"]);
      expect(await kept("other", "t1")).toEqual(["c"]);
    });

    it("leaves a conversation on screen to its own screen", async () => {
      await savePendingSends(key("desk", "t2"), [entry("a")]);
      const hide = showConversation(key("desk", "t2"));
      const send = vi.fn(async () => ({ sent: true as const, queued: false }));
      await flushPendingSends("desk", send);
      expect(send).not.toHaveBeenCalled();
      hide();
      await flushPendingSends("desk", send);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("stops when the connection drops and keeps everything", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a"), entry("b")]);
      await savePendingSends(key("desk", "t2"), [entry("c")]);
      const send = vi.fn(async () => { throw new Error("Host is disconnected"); });
      await flushPendingSends("desk", send);
      expect(send).toHaveBeenCalledTimes(1);
      expect([...await kept("desk", "t1"), ...await kept("desk", "t2")]).toEqual(["a", "b", "c"]);
    });

    it("goes on with another conversation when one is refused", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a"), entry("b")]);
      await savePendingSends(key("desk", "t2"), [entry("c")]);
      const send = vi.fn(async (tab: string) => tab === "t1" ? { sent: false as const, message: "No such tab" } : { sent: true as const, queued: false });
      await flushPendingSends("desk", send);
      expect(send.mock.calls.map(([tab]) => tab)).toEqual(["t1", "t2"]);
      expect(await kept("desk", "t1")).toEqual(["a", "b"]);
      expect(await kept("desk", "t2")).toEqual([]);
    });

    const hostApi = (over: { events?: AgentEvent[]; hasMore?: boolean; sendIds?: number } = {}) => ({
      features: vi.fn(async () => ({ sendIds: over.sendIds ?? 1 })),
      reassemblesFragments: vi.fn(async () => true),
      tail: vi.fn(async () => ({ events: over.events ?? [], hasMore: over.hasMore ?? false })),
      sendSession: vi.fn(async (..._args: unknown[]) => ({ sent: true as const, queued: false })),
    });
    const connect = (api: ReturnType<typeof hostApi>, host = "desk") => connectPendingSends(host, api as unknown as Parameters<typeof connectPendingSends>[1]);

    it("sends a saved message once after a connect, under the id it was first sent with", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a")]);
      const api = hostApi();
      const stop = connect(api);
      await vi.waitFor(async () => expect(await kept("desk", "t1")).toEqual([]));
      stop();
      connect(api)();
      await kept("desk", "t1");
      expect(api.sendSession.mock.calls.map((call) => [call[0], call[1], call[3]])).toEqual([["t1", "Message a", "a"]]);
    });

    it("does not send what the agent already has, even if the computer was restarted since", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a")]);
      const api = hostApi({ events: [{ seq: 3, ts: new Date().toISOString(), payload: { type: "user_message", text: "Message a" } } as unknown as AgentEvent] });
      const stop = connect(api);
      await vi.waitFor(async () => expect(await kept("desk", "t1")).toEqual([]));
      expect(api.sendSession).not.toHaveBeenCalled();
      stop();
    });

    it("finds a delivered message by its place in the transcript when this phone's clock is ahead", async () => {
      const said = { seq: 41, ts: new Date(Date.now() - 5 * 60_000).toISOString(), payload: { type: "user_message", text: "Message a" } } as unknown as AgentEvent;
      await savePendingSends(key("desk", "t1"), [{ ...entry("a"), afterSeq: 40 }]);
      const api = hostApi({ events: [said], hasMore: true });
      const stop = connect(api);
      await vi.waitFor(async () => expect(await kept("desk", "t1")).toEqual([]));
      expect(api.sendSession).not.toHaveBeenCalled();
      stop();
    });

    it("does not send into a transcript that was started anew, and says that it is not known", async () => {
      await savePendingSends(key("desk", "t1"), [{ ...entry("a"), afterSeq: 40 }]);
      const api = hostApi({ events: [{ seq: 3, ts: new Date().toISOString(), payload: { type: "assistant_text", text: "Hello" } } as unknown as AgentEvent] });
      const stop = connect(api);
      await vi.waitFor(async () => expect((await loadPendingSends(key("desk", "t1")))[0]?.problem).toBe("unconfirmed"));
      expect(api.sendSession).not.toHaveBeenCalled();
      stop();
    });

    it("keeps a message, and does not send it, when it cannot tell whether the agent has it", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a")]);
      const later = { seq: 900, ts: new Date(Date.now() + 60_000).toISOString(), payload: { type: "assistant_text", text: "Still working" } } as unknown as AgentEvent;
      const endless = hostApi({ events: [later], hasMore: true });
      connect(endless);
      await vi.waitFor(async () => expect((await loadPendingSends(key("desk", "t1")))[0]?.problem).toBe("unconfirmed"));
      expect(endless.tail).toHaveBeenCalledTimes(10);
      await savePendingSends(key("desk", "t1"), [entry("a")]);
      const older = hostApi({ sendIds: 0 });
      connect(older);
      await vi.waitFor(() => expect(older.features).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve));
      expect(endless.sendSession).not.toHaveBeenCalled();
      expect(older.sendSession).not.toHaveBeenCalled();
      expect(await kept("desk", "t1")).toEqual(["a"]);
    });

    it("sends the rest when the conversation is left while its messages are on their way", async () => {
      await savePendingSends(key("desk", "t9"), [entry("a"), entry("b")]);
      const api = hostApi();
      const hide = showConversation(key("desk", "t9"));
      const stop = connect(api);
      let release!: () => void;
      const resend = vi.fn(() => new Promise<{ sent: true; queued: boolean }>((resolve) => { release = () => resolve({ sent: true, queued: false }); }));
      function Harness() {
        usePendingSends({ stateKey: key("desk", "t9"), connected: true, epoch: 1, events: NOTHING, serverQueue: NO_QUEUE, resend });
        return null;
      }
      await act(async () => { root.render(<Harness />); });
      expect(resend).toHaveBeenCalledTimes(1);
      await act(async () => { root.render(null); });
      hide();
      release();
      await vi.waitFor(async () => expect(await kept("desk", "t9")).toEqual([]));
      expect(resend).toHaveBeenCalledTimes(1);
      expect(api.sendSession.mock.calls.map((call) => call[3])).toEqual(["b"]);
      stop();
    });

    it("forgets the messages of a computer that is removed, and all of them on sign-out", async () => {
      await savePendingSends(key("desk", "t1"), [entry("a")]);
      await savePendingSends(key("other", "t1"), [entry("b")]);
      await forgetPendingSends("desk");
      expect(await kept("desk", "t1")).toEqual([]);
      expect(await kept("other", "t1")).toEqual(["b"]);
      await forgetPendingSends();
      expect(storage.size).toBe(0);
    });
  });

  it("recognises a message of attachments only in the transcript, so it is not sent twice", () => {
    const photo: PendingQueuedSend = { id: "photo", text: "", inputs: [], createdAt: Date.now() };
    const at = (ts: number, text: string) => ({ seq: 1, ts: new Date(ts).toISOString(), payload: { type: "user_message", text } }) as unknown as AgentEvent;
    expect(isPendingSendConfirmed(photo, [at(Date.now(), "")])).toBe(true);
    expect(isPendingSendConfirmed(photo, [at(Date.now(), "Something else")])).toBe(false);
    expect(isPendingSendConfirmed(photo, [at(Date.now() - 60_000, "")])).toBe(false);
  });

  const noteOf = (item: PendingQueuedSend) => {
    // Also while connected: nothing else would say it.
    const [row] = pendingSendRows([item], [], true);
    return row?.kind === "turn" && row.row.kind === "prompt" ? row.row.note : undefined;
  };

  it("says so, instead of dropping it, when a saved message is too old to be sent by itself", async () => {
    const day = 24 * 60 * 60 * 1000;
    const key = JSON.stringify(["desk", "s", "t"]);
    await savePendingSends(key, [{ id: "old", text: "Deploy it", inputs: [], createdAt: Date.now() - day - 1000 }]);
    const send = vi.fn(async () => ({ sent: true as const, queued: false }));
    await flushPendingSends("desk", send);
    expect(send).not.toHaveBeenCalled();
    const stored = await loadPendingSends(key);
    expect(stored.map((item) => item.problem)).toEqual(["expired"]);
    expect(noteOf(stored[0]!)).toContain("not sent again");
    // Only such a row offers Remove.
    expect(unsentIdOfRow("pending-send:old:0", stored)).toBe("old");
    expect(unsentIdOfRow("pending-send:new:0", [{ id: "new", text: "Later", inputs: [], createdAt: Date.now() }])).toBeNull();
    // It stays until the person removes it.
    expect(await loadPendingSends(key, Date.now() + 30 * day)).toHaveLength(1);
  });

  it("never sends a saved message again without the attachments it was written with", async () => {
    const key = JSON.stringify(["desk", "s", "t"]);
    const photo = { mediaType: "image/png", data: "A".repeat(600 * 1024), name: "screen.png" };
    await savePendingSends(key, [{ id: "photo", text: "What is wrong here?", inputs: [photo], createdAt: Date.now() }]);
    // The app was closed and opened: only what was stored is left.
    const stored = await loadPendingSends(key);
    expect(stored).toMatchObject([{ id: "photo", inputs: [], problem: "attachments" }]);
    const send = vi.fn(async () => ({ sent: true as const, queued: false }));
    await flushPendingSends("desk", send);
    expect(send).not.toHaveBeenCalled();
    expect(noteOf(stored[0]!)).toContain("attachments");
    // Saved again as it is, it still says so.
    await savePendingSends(key, stored);
    expect((await loadPendingSends(key))[0]?.problem).toBe("attachments");
  });

  it("matches at most one pending send per user_message event and does not storm RPCs while streaming after a refusal", async () => {
    const now = Date.now();
    const img = { mediaType: "image/png", data: "abc", name: "a.png" };
    const first: PendingQueuedSend = { id: "img-1", text: "", inputs: [img], createdAt: now, afterSeq: 5 };
    const second: PendingQueuedSend = { id: "img-2", text: "", inputs: [img], createdAt: now, afterSeq: 5 };
    const arrived = {
      seq: 6,
      ts: new Date(now).toISOString(),
      payload: { type: "user_message", text: "", images: [{ url: "x", name: "a.png" }] },
    } as unknown as AgentEvent;
    expect(reconcilePendingSends([first, second], [arrived]).map((item) => item.id)).toEqual(["img-2"]);

    // A refused send must not re-fire delivered/resend on every streaming assistant event.
    const resend = vi.fn(async () => ({ sent: false as const, message: "Rate limited" }));
    let api!: ReturnType<typeof usePendingSends>;
    const key = JSON.stringify(["desk", "s-storm", "t-storm"]);
    function Harness({ connected, epoch, events }: { connected: boolean; epoch: number; events: AgentEvent[] }) {
      api = usePendingSends({ stateKey: key, connected, epoch, events, serverQueue: NO_QUEUE, resend });
      return null;
    }
    await act(async () => { root.render(<Harness connected epoch={1} events={[]} />); });
    await act(async () => { await api.recordQueued({ id: "refused-1", text: "Hello", inputs: [], createdAt: now }); });
    await act(async () => { root.render(<Harness connected={false} epoch={1} events={[]} />); });
    await act(async () => { root.render(<Harness connected epoch={2} events={[]} />); });
    await vi.waitFor(() => expect(resend).toHaveBeenCalledTimes(1));
    for (let seq = 1; seq <= 5; seq++) {
      const chunk = { seq, ts: new Date(now).toISOString(), payload: { type: "assistant_text", text: `chunk ${seq}` } } as unknown as AgentEvent;
      await act(async () => { root.render(<Harness connected epoch={2} events={[chunk]} />); });
    }
    expect(resend).toHaveBeenCalledTimes(1);

    // Forgetting pending sends for this host clears mounted hook state immediately.
    await act(async () => { await forgetPendingSends("desk"); });
    expect(api.pendingSends).toEqual([]);
  });
});
