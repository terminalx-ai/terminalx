import { Buffer } from "buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceConnectionState, WorkspaceNotification } from "@terminalx/portable/workspace";
import {
  CloudDesktopStream,
  decodedStandardBase64Length,
  parseDesktopAgent,
  parseDesktopAgentParams,
  type DesktopRpcClient,
} from "./desktopChannel";

function makeClient(initial?: WorkspaceConnectionState) {
  let connection: WorkspaceConnectionState = initial ?? {
    state: "connected",
    runtimeGeneration: 1,
    runtimeEpoch: "ep-1",
    runtimeVersion: "0.3.0",
    capabilities: ["cloud-desktop/1"],
    authority: "participate",
  };
  const notifyListeners = new Set<(event: WorkspaceNotification) => void>();
  const stateListeners = new Set<(state: WorkspaceConnectionState) => void>();
  const call = vi.fn(async (method: string, _params: Record<string, unknown>) => {
    if (method === "desktop.open") {
      return { streamId: "desktop-1", window: 64, maxWriteBytes: 16 };
    }
    return {};
  });
  const client: DesktopRpcClient = {
    get connection() {
      return connection;
    },
    call: call as DesktopRpcClient["call"],
    onNotification(listener) {
      notifyListeners.add(listener);
      return () => notifyListeners.delete(listener);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };
  return {
    client,
    call,
    emit(event: WorkspaceNotification) {
      for (const listener of [...notifyListeners]) listener(event);
    },
    setConnection(next: WorkspaceConnectionState) {
      connection = next;
      for (const listener of [...stateListeners]) listener(next);
    },
  };
}

describe("CloudDesktopStream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates standard base64 lengths accurately", () => {
    expect(decodedStandardBase64Length(Buffer.from("RFB 003.008\n").toString("base64"))).toBe(12);
    expect(decodedStandardBase64Length(Buffer.from("a").toString("base64"))).toBe(1);
    expect(decodedStandardBase64Length(Buffer.from("ab").toString("base64"))).toBe(2);
    expect(decodedStandardBase64Length("")).toBe(-1);
    expect(decodedStandardBase64Length("not-valid!")).toBe(-1);
    expect(decodedStandardBase64Length("abc")).toBe(-1);
  });

  it("opens desktop stream, buffers early frames, passes base64 through, and batches desktop.ack", async () => {
    const mock = makeClient();
    let resolveOpen!: (value: { streamId: string; window: number; maxWriteBytes: number }) => void;
    mock.call.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));

    const received: Array<{ b64: string; len: number }> = [];
    const onOpen = vi.fn();
    const stream = new CloudDesktopStream(mock.client, true, {
      onOpen,
      onData: (b64, len) => received.push({ b64, len }),
    });

    const greeting = Buffer.from("RFB 003.008\n").toString("base64");
    // Early frame arrives before desktop.open resolves
    mock.emit({ event: "desktop.data", params: { streamId: "desktop-1", data: greeting } });
    expect(received).toEqual([]);

    resolveOpen({ streamId: "desktop-1", window: 128, maxWriteBytes: 32 });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    expect(received).toEqual([{ b64: greeting, len: 12 }]);
    // Below threshold (floor(128/4)=32), ack flushes on 16ms timer
    await vi.advanceTimersByTimeAsync(16);
    expect(mock.call).toHaveBeenCalledWith("desktop.ack", { streamId: "desktop-1", bytes: 12 });

    // Sending >= 32 bytes flushes ack immediately without waiting for timer
    const big = Buffer.alloc(32, 7).toString("base64");
    mock.emit({ event: "desktop.data", params: { streamId: "desktop-1", data: big } });
    expect(mock.call).toHaveBeenCalledWith("desktop.ack", { streamId: "desktop-1", bytes: 32 });

    stream.close();
    expect(mock.call).toHaveBeenCalledWith("desktop.close", { streamId: "desktop-1" });
  });

  it("enforces outbound window flow control and resumes on desktop.drained", async () => {
    const mock = makeClient();
    mock.call.mockImplementation(async (method: string) => {
      if (method === "desktop.open") return { streamId: "desktop-2", window: 16, maxWriteBytes: 8 };
      return {};
    });

    const onOpen = vi.fn();
    const stream = new CloudDesktopStream(mock.client, true, { onOpen });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    // Send 24 bytes: window=16, maxWriteBytes=8 -> two 8-byte writes immediately, 8 bytes queued
    stream.sendBytes(new Uint8Array(24).fill(1));
    await Promise.resolve();

    const writes = () => mock.call.mock.calls.filter(([method]) => method === "desktop.write");
    expect(writes()).toHaveLength(2);

    // Draining 8 bytes releases the third 8-byte chunk
    mock.emit({ event: "desktop.drained", params: { streamId: "desktop-2", bytes: 8 } });
    expect(writes()).toHaveLength(3);

    stream.close();
  });

  it("reports desktop.closed reason and tears down on runtime generation swap", async () => {
    const mock = makeClient();
    const onCloseReason = vi.fn();
    const onClose = vi.fn();
    const onOpen = vi.fn();
    new CloudDesktopStream(mock.client, false, { onOpen, onCloseReason, onClose });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    mock.emit({ event: "desktop.closed", params: { streamId: "desktop-1", reason: "superseded" } });
    expect(onCloseReason).toHaveBeenCalledWith("superseded");
    expect(onClose).toHaveBeenCalledWith(false);
    // Runtime already closed it; should not call desktop.close back
    expect(mock.call).not.toHaveBeenCalledWith("desktop.close", expect.anything());

    // New stream closes automatically if connection swaps generation
    const onClose2 = vi.fn();
    const onOpen2 = vi.fn();
    new CloudDesktopStream(mock.client, false, { onOpen: onOpen2, onClose: onClose2 });
    await vi.waitFor(() => expect(onOpen2).toHaveBeenCalledTimes(1));
    mock.setConnection({
      state: "connected",
      runtimeGeneration: 2,
      runtimeEpoch: "ep-2",
      runtimeVersion: "0.3.0",
      capabilities: ["cloud-desktop/1"],
      authority: "participate",
    });
    await vi.waitFor(() => expect(onClose2).toHaveBeenCalledWith(false));
  });

  it("parses desktop.agent notifications and takeControl/handBack results", () => {
    expect(
      parseDesktopAgent({
        event: "desktop.agent",
        params: {
          browser: "on",
          driving: { agent: "Claude Code", tabTitle: "Main", action: "Clicking Sign in", actions: 4, held: false },
        },
      }),
    ).toEqual({
      browser: "on",
      driving: { agent: "Claude Code", tabTitle: "Main", action: "Clicking Sign in", actions: 4, held: false },
    });

    expect(parseDesktopAgentParams({ browser: "on", driving: null })).toEqual({
      browser: "on",
      driving: null,
    });
    expect(parseDesktopAgentParams({ browser: "bogus" })).toBeNull();
  });
});
