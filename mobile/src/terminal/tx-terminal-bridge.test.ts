import { describe, expect, it, vi } from "vitest";
import {
  createTxTerminalSession,
  encodeStickyModifiedKey,
  encodeTerminalPaste,
  isNativeTerminalAvailable,
  type TxTerminalViewHandle,
} from "../../modules/tx-terminal";
import { TxNativeWebSocket, isTxWebSocketAvailable, type TxWebSocketNativeModule } from "../../modules/tx-web-socket";
import {
  endAgentLiveActivity,
  endAllAgentLiveActivities,
  isLiveActivitiesEnabled,
  shortChipForStatus,
  startAgentLiveActivity,
  syncActiveSessionOnScreen,
  updateAgentLiveActivity,
  type TxLiveActivitiesNativeModule,
} from "../../modules/tx-live-activities";

describe("tx-terminal bridge & xterm-headless fallback", () => {
  it("falls back to xterm-headless when native libghostty-vt is not linked", async () => {
    expect(isNativeTerminalAvailable()).toBe(false);
    const session = createTxTerminalSession({ cols: 40, rows: 10 });
    expect(session.backend).toBe("xterm-headless");

    await session.writeOutput("\x1b[32mhello\x1b[0m terminalx\r\nsecond line");
    const visible = await session.captureVisibleOutput();
    expect(visible).toContain("hello terminalx");
    expect(visible).toContain("second line");

    session.resize(60, 15);
    expect(session.cols).toBe(60);
    expect(session.rows).toBe(15);

    await session.writeOutput("fresh screen", true);
    expect(await session.captureVisibleOutput()).toBe("fresh screen");

    session.dispose();
  });

  it("routes output and visible capture to native libghostty-vt when linked", async () => {
    const writes: { data: string; reset: boolean }[] = [];
    const nativeView: TxTerminalViewHandle = {
      writeOutput: vi.fn(async (data, reset) => { writes.push({ data, reset }); }),
      resetInput: vi.fn(async () => undefined),
      captureVisible: vi.fn(async () => "native-viewport-snapshot"),
    };
    const session = createTxTerminalSession({
      nativeModule: { engine: "libghostty-vt", hardwareKeyRevision: 1, outputRevision: 1 },
      nativeView,
    });
    expect(session.backend).toBe("libghostty-vt");
    await session.writeOutput("echo hi\r\n", false);
    expect(writes).toEqual([{ data: "echo hi\r\n", reset: false }]);
    expect(await session.captureVisibleOutput()).toBe("native-viewport-snapshot");
    session.dispose();
  });

  it("sanitizes pasted text and encodes sticky modifier keys", () => {
    expect(encodeTerminalPaste("line1\nline2\x00\x07\r\nline3")).toBe("line1\rline2\rline3");
    expect(encodeTerminalPaste("abc\ndef", true)).toBe("\x1b[200~abc\rdef\x1b[201~");
    expect(encodeStickyModifiedKey("c", { ctrl: true })).toBe("\x03");
    expect(encodeStickyModifiedKey("b", { alt: true })).toBe("\x1bb");
    expect(encodeStickyModifiedKey("ArrowLeft", { ctrl: true })).toBe("\x1b[1;5D");
    expect(encodeStickyModifiedKey("ArrowUp", { alt: true })).toBe("\x1b[1;3A");
  });
});

describe("tx-web-socket & tx-live-activities JS bridges", () => {
  it("handles missing native module gracefully and wraps a mock TxWebSocket", () => {
    expect(isTxWebSocketAvailable()).toBe(false);
    const listeners = new Map<string, (event: any) => void>();
    const sentText: string[] = [];
    const closed: { id: number; code: number; reason: string }[] = [];
    const mockNative: TxWebSocketNativeModule = {
      connect: vi.fn(() => 7),
      sendText: vi.fn((_id, text) => { sentText.push(text); }),
      sendBinary: vi.fn(),
      close: vi.fn((id, code, reason) => { closed.push({ id, code, reason }); }),
      addListener: vi.fn((event, listener) => {
        listeners.set(event, listener);
        return { remove: vi.fn(() => { listeners.delete(event); }) };
      }) as TxWebSocketNativeModule["addListener"],
    };

    const received: (string | Uint8Array)[] = [];
    let opened = false;
    let closeCode = 0;
    const ws = new TxNativeWebSocket(
      "wss://relay.terminalx.dev",
      [],
      {
        onOpen: () => { opened = true; },
        onMessage: (payload) => { received.push(payload); },
        onClose: (event) => { closeCode = event.code; },
      },
      mockNative,
    );

    listeners.get("open")?.({ id: 7 });
    listeners.get("message")?.({ id: 7, text: "hello" });
    listeners.get("message")?.({ id: 999, text: "ignored-other-id" });
    ws.send("ping");
    ws.close(1000, "bye");
    listeners.get("close")?.({ id: 7, code: 1000, reason: "bye", wasClean: true });

    expect(opened).toBe(true);
    expect(received).toEqual(["hello"]);
    expect(sentText).toEqual(["ping"]);
    expect(closed).toEqual([{ id: 7, code: 1000, reason: "bye" }]);
    expect(closeCode).toBe(1000);
  });

  it("gracefully no-ops live activities when unlinked and delegates when linked", async () => {
    expect(isLiveActivitiesEnabled(null)).toBe(false);
    expect(await startAgentLiveActivity({
      sessionId: "s-1",
      hostName: "Studio",
      status: "running",
      title: "Refactor",
      detail: "Editing files",
    }, null)).toBeNull();
    expect(shortChipForStatus("waiting_for_approval")).toBe("Approve");

    const mockLive: TxLiveActivitiesNativeModule = {
      areActivitiesEnabled: vi.fn(() => true),
      startActivity: vi.fn(async () => "act-1"),
      updateActivity: vi.fn(async () => true),
      endActivity: vi.fn(async () => true),
      endAllActivities: vi.fn(async () => 1),
      setActiveSessionOnScreen: vi.fn(),
    };

    expect(isLiveActivitiesEnabled(mockLive)).toBe(true);
    const id = await startAgentLiveActivity(
      { sessionId: "s-1", hostName: "Studio", status: "running", title: "Build", detail: "Compiling" },
      mockLive,
    );
    expect(id).toBe("act-1");
    expect(await updateAgentLiveActivity("act-1", { status: "completed", title: "Build", detail: "Done" }, mockLive)).toBe(true);
    syncActiveSessionOnScreen("s-1", mockLive);
    expect(mockLive.setActiveSessionOnScreen).toHaveBeenCalledWith("s-1");
    expect(await endAgentLiveActivity("act-1", "immediate", mockLive)).toBe(true);
    expect(await endAllAgentLiveActivities(mockLive)).toBe(1);
  });
});
