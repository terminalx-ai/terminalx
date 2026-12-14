// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import {
  isPendingSendConfirmed,
  loadPendingSends,
  pendingSendRows,
  reconcilePendingSends,
  savePendingSends,
  usePendingSends,
  type PendingQueuedSend,
} from "./pending-sends";

const storage = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
  },
}));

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
});
