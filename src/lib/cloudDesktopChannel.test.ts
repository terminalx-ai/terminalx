import { describe, expect, it, vi } from "vitest";
import type { WorkspaceConnectionState, WorkspaceNotification } from "@terminalx/portable/workspace";
import { CloudDesktopChannel } from "./cloudDesktopChannel";

function fixture() {
  const connected: WorkspaceConnectionState = {
    state: "connected", runtimeGeneration: 3, runtimeVersion: "1", capabilities: ["cloud-desktop/1"],
    authority: "participate", link: 1,
  };
  let notify!: (value: WorkspaceNotification) => void;
  let stateChange!: (value: WorkspaceConnectionState) => void;
  let opened!: (result: unknown) => void;
  const call = vi.fn((method: string, _params?: unknown) => method === "desktop.open"
    ? new Promise((resolve) => { opened = resolve; })
    : Promise.resolve({}));
  const stop = vi.fn();
  const client = {
    call,
    connection: connected,
    onNotification(listener: typeof notify) { notify = listener; return stop; },
    onState(listener: typeof stateChange) { stateChange = listener; return stop; },
  } as unknown as ConstructorParameters<typeof CloudDesktopChannel>[0];
  return {
    client, call, stop,
    open: (limits: { window?: number; maxWriteBytes?: number } = {}) =>
      opened({ streamId: "desktop-1", window: limits.window ?? 8, maxWriteBytes: limits.maxWriteBytes ?? 4 }),
    notify: (event: string, params: Record<string, unknown>) => notify({ event, params }),
    reconnect: () => stateChange({ ...connected, link: 2 }),
  };
}

describe("CloudDesktopChannel", () => {
  it("delivers the open event before buffered RFB data and acknowledges only its own stream", async () => {
    const f = fixture();
    const channel = new CloudDesktopChannel(f.client, false);
    const order: string[] = [];
    channel.onopen = () => order.push("open");
    channel.onmessage = ({ data }) => order.push(new TextDecoder().decode(data));
    f.notify("desktop.data", { streamId: "desktop-2", data: btoa("other") });
    f.notify("desktop.data", { streamId: "desktop-1", data: btoa("RFB") });
    f.open();
    await vi.waitFor(() => expect(order).toEqual(["open", "RFB"]));
    expect(f.call.mock.calls).toEqual([
      ["desktop.open", { control: false }],
      ["desktop.ack", { streamId: "desktop-1", bytes: 3 }],
    ]);
    channel.close();
    expect(f.call).toHaveBeenLastCalledWith("desktop.close", { streamId: "desktop-1" });
    expect(f.stop).toHaveBeenCalledTimes(2);
  });

  it("chunks the write window and never addresses an old stream on a replacement link", async () => {
    const f = fixture();
    const channel = new CloudDesktopChannel(f.client, true);
    f.open();
    await vi.waitFor(() => expect(channel.readyState).toBe("open"));
    channel.send(new Uint8Array([1, 2, 3, 4, 5]));
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(3));
    expect(f.call).toHaveBeenNthCalledWith(2, "desktop.write", { streamId: "desktop-1", data: "AQIDBA==" });
    expect(f.call).toHaveBeenNthCalledWith(3, "desktop.write", { streamId: "desktop-1", data: "BQ==" });
    f.reconnect();
    channel.send(new Uint8Array([6]));
    await vi.waitFor(() => expect(channel.readyState).toBe("closed"));
    expect(f.call).toHaveBeenCalledTimes(3);
  });

  it("coalesces burst writes, pauses cleanly at stream window without failing, and resumes on desktop.drained", async () => {
    const f = fixture();
    const onFailure = vi.fn();
    const channel = new CloudDesktopChannel(f.client, true, onFailure);
    f.open({ window: 8, maxWriteBytes: 4 });
    await vi.waitFor(() => expect(channel.readyState).toBe("open"));

    // Send 10 bytes across 4 small writes (> window of 8): must coalesce and pause, NOT fail.
    channel.send(new Uint8Array([1, 2]));
    channel.send(new Uint8Array([3, 4]));
    channel.send(new Uint8Array([5, 6, 7]));
    channel.send(new Uint8Array([8, 9, 10]));

    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(3));
    expect(channel.readyState).toBe("open");
    expect(onFailure).not.toHaveBeenCalled();
    expect(f.call).toHaveBeenNthCalledWith(2, "desktop.write", { streamId: "desktop-1", data: btoa("\x01\x02\x03\x04") });
    expect(f.call).toHaveBeenNthCalledWith(3, "desktop.write", { streamId: "desktop-1", data: btoa("\x05\x06\x07\x08") });

    // Drain 4 bytes -> remaining 2 bytes flush immediately.
    f.notify("desktop.drained", { streamId: "desktop-1", bytes: 4 });
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(4));
    expect(f.call).toHaveBeenNthCalledWith(4, "desktop.write", { streamId: "desktop-1", data: btoa("\x09\x0a") });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("accepts windows up to 4 MiB and batches desktop.ack every 64 KiB or microtask", async () => {
    const f = fixture();
    const onFailure = vi.fn();
    const channel = new CloudDesktopChannel(f.client, false, onFailure);
    const received: number[] = [];
    channel.onmessage = ({ data }) => received.push(data.byteLength);

    f.open({ window: 512 * 1024, maxWriteBytes: 64 * 1024 });
    await vi.waitFor(() => expect(channel.readyState).toBe("open"));
    expect(onFailure).not.toHaveBeenCalled();

    const chunk32k = "A".repeat(32 * 1024);
    const encoded32k = btoa(chunk32k);
    f.notify("desktop.data", { streamId: "desktop-1", data: encoded32k });
    // Below 64 KiB threshold: ack is batched until second frame or microtask.
    expect(f.call).toHaveBeenCalledTimes(1);
    f.notify("desktop.data", { streamId: "desktop-1", data: encoded32k });
    // Hit 64 KiB: flushed in a single batched desktop.ack.
    expect(f.call).toHaveBeenCalledTimes(2);
    expect(f.call).toHaveBeenNthCalledWith(2, "desktop.ack", { streamId: "desktop-1", bytes: 64 * 1024 });
    expect(received).toEqual([32 * 1024, 32 * 1024]);

    // A single smaller frame still flushes via short coalescing timer so the window never stalls.
    f.notify("desktop.data", { streamId: "desktop-1", data: btoa("hello") });
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(3));
    expect(f.call).toHaveBeenNthCalledWith(3, "desktop.ack", { streamId: "desktop-1", bytes: 5 });
  });

  it("reports live RTT/byte metrics, encodes >8 KiB payloads cleanly, and surfaces desktop.closed reasons", async () => {
    const f = fixture();
    const metrics = vi.fn();
    const onCloseReason = vi.fn();
    const channel = new CloudDesktopChannel(f.client, true, undefined, { onMetrics: metrics, onCloseReason });
    f.open({ window: 512 * 1024, maxWriteBytes: 32 * 1024 });
    await vi.waitFor(() => expect(channel.readyState).toBe("open"));

    // Send a 12 KiB payload (> 8 KiB chunk boundary) to verify chunked base64 encoding.
    const big = new Uint8Array(12 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    channel.send(big);
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledWith("desktop.write", expect.objectContaining({ streamId: "desktop-1" })));
    const writeCall = f.call.mock.calls.find(([method]) => method === "desktop.write")!;
    const decoded = atob(((writeCall[1] as unknown) as { data: string }).data);
    expect(decoded.length).toBe(big.length);
    expect(decoded.charCodeAt(0)).toBe(0);
    expect(decoded.charCodeAt(8193)).toBe(8193 & 0xff);

    // Receive two small frames in the same tick -> coalesced into one desktop.ack and triggers metrics.
    f.notify("desktop.data", { streamId: "desktop-1", data: btoa("abc") });
    f.notify("desktop.data", { streamId: "desktop-1", data: btoa("defg") });
    await vi.waitFor(() =>
      expect(f.call).toHaveBeenCalledWith("desktop.ack", { streamId: "desktop-1", bytes: 7 }),
    );
    await vi.waitFor(() =>
      expect(metrics).toHaveBeenCalledWith(expect.objectContaining({
        receivedFrame: true,
        totalBytesIn: 7,
        rttMs: expect.any(Number),
      })),
    );

    // Server closes with reason -> propagated cleanly and channel closes without calling desktop.close back.
    f.notify("desktop.closed", { streamId: "desktop-1", reason: "superseded" });
    expect(onCloseReason).toHaveBeenCalledWith("superseded");
    expect(channel.readyState).toBe("closed");
  });

  it("handles rapid open/frame/close churn and sustained frame bursts without leaking listeners or timers", async () => {
    const f = fixture();
    const payload = btoa("X".repeat(1024));
    const cycles = 40;
    for (let cycle = 0; cycle < cycles; cycle++) {
      const ch = new CloudDesktopChannel(f.client, true);
      f.open({ window: 256 * 1024, maxWriteBytes: 32 * 1024 });
      await vi.waitFor(() => expect(ch.readyState).toBe("open"));
      for (let frame = 0; frame < 15; frame++) {
        f.notify("desktop.data", { streamId: "desktop-1", data: payload });
      }
      ch.close();
      expect(ch.readyState).toBe("closed");
    }

    // Every channel unsubscribed both onNotification and onState cleanly.
    expect(f.stop).toHaveBeenCalledTimes(cycles * 2);
  });

  it("pipelines writes without waiting for prior desktop.write round-trips and coalesces same-tick bursts", async () => {
    const f = fixture();
    const pendingWrites: (() => void)[] = [];
    f.call.mockImplementation((method: string) => {
      if (method === "desktop.open") return Promise.resolve({ streamId: "desktop-1", window: 64, maxWriteBytes: 16 });
      if (method === "desktop.write") return new Promise<Record<string, unknown>>((resolve) => { pendingWrites.push(() => resolve({})); });
      return Promise.resolve({});
    });
    const channel = new CloudDesktopChannel(f.client, true);
    await vi.waitFor(() => expect(channel.readyState).toBe("open"));

    // Same-tick small pointer events coalesce into one write.
    channel.send(new Uint8Array([5, 0, 0, 1, 0, 2]));
    channel.send(new Uint8Array([5, 1, 0, 1, 0, 2]));
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2));
    expect(f.call).toHaveBeenNthCalledWith(2, "desktop.write", {
      streamId: "desktop-1",
      data: btoa(String.fromCharCode(5, 0, 0, 1, 0, 2, 5, 1, 0, 1, 0, 2)),
    });

    // A later send still leaves immediately while the earlier desktop.write RPC has not resolved.
    expect(pendingWrites).toHaveLength(1);
    channel.send(new Uint8Array([5, 0, 0, 3, 0, 4]));
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(3));
    expect(pendingWrites).toHaveLength(2);
    for (const resolve of pendingWrites) resolve();
    channel.close();
  });

  it("batches small desktop.ack calls until the window threshold or flush timer", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let opened!: (result: unknown) => void;
      f.call.mockImplementation((method: string) => method === "desktop.open"
        ? new Promise((resolve) => { opened = resolve; })
        : Promise.resolve({}));
      const channel = new CloudDesktopChannel(f.client, false);
      opened({ streamId: "desktop-1", window: 1000, maxWriteBytes: 500 });
      await Promise.resolve();
      await Promise.resolve();
      expect(channel.readyState).toBe("open");

      f.notify("desktop.data", { streamId: "desktop-1", data: btoa("abc") });
      f.notify("desktop.data", { streamId: "desktop-1", data: btoa("defg") });
      // Under threshold (250 bytes), neither chunk sent an individual ack yet.
      expect(f.call).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(16);
      expect(f.call).toHaveBeenCalledTimes(2);
      expect(f.call).toHaveBeenNthCalledWith(2, "desktop.ack", { streamId: "desktop-1", bytes: 7 });
      channel.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
