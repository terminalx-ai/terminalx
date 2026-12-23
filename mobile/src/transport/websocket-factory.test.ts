import { describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import type { TxWebSocketNativeModule } from "../../modules/tx-web-socket";
import { encodeBase64, encodeHandshakeTranscript, validateHandshake, type MobileE2EEHello } from "./e2ee-contract";
import { openFrame, sealFrame } from "./e2ee-framing";
import { deriveKeySchedule } from "./e2ee-session";
import { RelayClient, RelayOuterError } from "./relay-client";
import { createTransportWebSocket, shouldUseNativeWebSocket, TxWebSocketAdapter } from "./websocket-factory";
import { encodeFragments, RELAY_MESSAGE_BYTES_LIMIT } from "./wire";

function createMockNativeWebSocketModule() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const sentText: { id: number; text: string }[] = [];
  const sentBinary: { id: number; bytes: Uint8Array }[] = [];
  const closed: { id: number; code: number; reason: string }[] = [];
  const connected: { id: number; url: string; protocols: string[] }[] = [];
  let nextId = 1;

  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };

  const nativeModule: TxWebSocketNativeModule = {
    connect: vi.fn((url, protocols) => {
      const id = nextId++;
      connected.push({ id, url, protocols });
      return id;
    }),
    sendText: vi.fn((id, text) => {
      sentText.push({ id, text });
    }),
    sendBinary: vi.fn((id, bytes) => {
      sentBinary.push({ id, bytes: new Uint8Array(bytes) });
    }),
    close: vi.fn((id, code, reason) => {
      closed.push({ id, code, reason });
    }),
    addListener: vi.fn((event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return {
        remove: vi.fn(() => {
          set.delete(listener);
        }),
      };
    }) as TxWebSocketNativeModule["addListener"],
  };

  return { nativeModule, emit, sentText, sentBinary, closed, connected };
}

describe("transport WebSocket factory (iOS TxWebSocket + fallback)", () => {
  it("selects native TxWebSocket on iOS when linked and falls back to global WebSocket on Android/web/tests", () => {
    const { nativeModule, connected } = createMockNativeWebSocketModule();

    expect(shouldUseNativeWebSocket({ platformOS: "ios", nativeModule })).toBe(true);
    expect(shouldUseNativeWebSocket({ platformOS: "ios", nativeModule: null })).toBe(false);
    expect(shouldUseNativeWebSocket({ platformOS: "android", nativeModule })).toBe(false);
    expect(shouldUseNativeWebSocket({ platformOS: "web", nativeModule })).toBe(false);
    expect(shouldUseNativeWebSocket({ platformOS: undefined, nativeModule })).toBe(false);

    const iosSocket = createTransportWebSocket("wss://relay.terminalx.dev/v1/connect/h1", {
      platformOS: "ios",
      nativeModule,
      protocols: ["tx.v2"],
    });
    expect(iosSocket).toBeInstanceOf(TxWebSocketAdapter);
    expect(connected).toEqual([
      { id: 1, url: "wss://relay.terminalx.dev/v1/connect/h1", protocols: ["tx.v2"] },
    ]);

    const fallbackCalls: { url: string; protocols?: string[] }[] = [];
    class FakeFallbackWebSocket {
      constructor(url: string, protocols?: string[]) {
        fallbackCalls.push({ url, protocols });
      }
    }

    const androidSocket = createTransportWebSocket("wss://relay.terminalx.dev/v1/connect/h2", {
      platformOS: "android",
      nativeModule,
      fallbackWebSocket: FakeFallbackWebSocket as unknown as typeof WebSocket,
    });
    expect(androidSocket).toBeInstanceOf(FakeFallbackWebSocket);

    const iosMissingNative = createTransportWebSocket("wss://relay.terminalx.dev/v1/connect/h3", {
      platformOS: "ios",
      nativeModule: null,
      fallbackWebSocket: FakeFallbackWebSocket as unknown as typeof WebSocket,
    });
    expect(iosMissingNative).toBeInstanceOf(FakeFallbackWebSocket);
    expect(fallbackCalls).toEqual([
      { url: "wss://relay.terminalx.dev/v1/connect/h2", protocols: undefined },
      { url: "wss://relay.terminalx.dev/v1/connect/h3", protocols: undefined },
    ]);
  });

  it("round-trips E2EE v2 fragmented binary frames (0x66) and binary terminal frames over iOS TxWebSocket", async () => {
    const mock = createMockNativeWebSocketModule();
    const desktopKey = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(29));
    let schedule: ReturnType<typeof deriveKeySchedule> | null = null;
    let inboundCounter = 0n;
    let outboundCounter = 0n;
    let partial: { bytes: Uint8Array; received: number } | null = null;
    const receivedRpcMethods: string[] = [];

    const sendEncryptedText = (id: number, value: unknown) => {
      const frame = sealFrame({
        payload: new TextEncoder().encode(JSON.stringify(value)),
        key: schedule!.desktopToMobileKey,
        sessionId: schedule!.sessionId,
        direction: "desktop-to-mobile",
        payloadKind: "text",
        counter: outboundCounter++,
      });
      mock.emit("message", { id, text: encodeBase64(frame) });
    };

    const sendEncryptedBinary = (id: number, payload: Uint8Array) => {
      const frame = sealFrame({
        payload,
        key: schedule!.desktopToMobileKey,
        sessionId: schedule!.sessionId,
        direction: "desktop-to-mobile",
        payloadKind: "binary",
        counter: outboundCounter++,
      });
      mock.emit("message", { id, data: frame });
    };

    const handleDecryptedRpc = (id: number, text: string) => {
      const msg = JSON.parse(text) as { type?: string; id?: string; method?: string; params?: { blob?: string } };
      if (msg.type === "e2ee_auth") {
        sendEncryptedText(id, {
          type: "e2ee_authenticated",
          v: 2,
          transcriptHashB64: encodeBase64(schedule!.transcriptHash),
        });
        return;
      }
      if (msg.method === "transport.negotiate") {
        receivedRpcMethods.push(msg.method);
        sendEncryptedText(id, { id: msg.id, ok: true, result: { fragments: 1 } });
        return;
      }
      if (msg.method === "blob.echo") {
        receivedRpcMethods.push(msg.method);
        // Reply with a fragmented 0x66 binary response > RELAY_MESSAGE_BYTES_LIMIT.
        const responseBytes = new TextEncoder().encode(
          JSON.stringify({ id: msg.id, ok: true, result: { echoedLength: msg.params?.blob?.length ?? 0, tail: "X".repeat(RELAY_MESSAGE_BYTES_LIMIT + 1024) } }),
        );
        const fragments = encodeFragments(responseBytes, "relay");
        expect(fragments.length).toBeGreaterThan(1);
        for (const fragment of fragments) {
          expect(fragment[0]).toBe(0x66);
          sendEncryptedBinary(id, fragment);
        }
        return;
      }
      if (msg.method === "terminal.subscribe") {
        receivedRpcMethods.push(msg.method);
        sendEncryptedText(id, { id: msg.id, ok: true, result: { subscriptionId: "sub-1", streamId: 42 } });
        // Send a binary terminal frame ('t' magic + streamId=42 + seq=1 + opcode=1 data)
        const chunk = new TextEncoder().encode("binary-tty-chunk");
        const termFrame = new Uint8Array(16 + chunk.length);
        const dv = new DataView(termFrame.buffer);
        termFrame[0] = 0x74; // 't'
        termFrame[1] = 1; // version
        termFrame[2] = 1; // opcode = data
        dv.setUint32(4, 42, true);
        dv.setUint32(8, 0, true);
        dv.setUint32(12, 1, true);
        termFrame.set(chunk, 16);
        sendEncryptedBinary(id, termFrame);
      }
    };

    // Hook into sendText / sendBinary to drive the peer synchronously via microtasks.
    const origSendText = mock.nativeModule.sendText;
    mock.nativeModule.sendText = vi.fn((id: number, text: string) => {
      origSendText(id, text);
      queueMicrotask(() => {
        if (!schedule) {
          const parsed = JSON.parse(text) as { type: string } | MobileE2EEHello;
          if (parsed.type === "relay-auth") {
            mock.emit("message", { id, text: JSON.stringify({ type: "relay-hello", ok: true, credentialKind: "invite", leaseExpiresAt: Date.now() + 60_000 }) });
            return;
          }
          if (parsed.type === "e2ee_hello") {
            const hello = parsed as MobileE2EEHello;
            const desktopNonce = new Uint8Array(32).fill(9);
            const ready = {
              type: "e2ee_ready",
              v: 2,
              desktopPublicKeyB64: encodeBase64(desktopKey.publicKey),
              clientNonceB64: hello.clientNonceB64,
              desktopNonceB64: encodeBase64(desktopNonce),
              selection: { framing: 2, payloadKinds: ["text", "binary"] },
              context: hello.context,
            };
            const handshake = validateHandshake(hello, ready)!;
            const clientPubKey = Uint8Array.from(atob(hello.clientPublicKeyB64), (c) => c.charCodeAt(0));
            const shared = nacl.box.before(clientPubKey, desktopKey.secretKey);
            schedule = deriveKeySchedule(shared, encodeHandshakeTranscript(handshake), handshake.clientNonce, handshake.desktopNonce);
            mock.emit("message", { id, text: JSON.stringify(ready) });
            return;
          }
        }
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const opened = openFrame({
          frame: bytes,
          key: schedule!.mobileToDesktopKey,
          sessionId: schedule!.sessionId,
          direction: "mobile-to-desktop",
          payloadKind: "text",
          expectedCounter: inboundCounter++,
        })!;
        handleDecryptedRpc(id, new TextDecoder().decode(opened));
      });
    });

    const origSendBinary = mock.nativeModule.sendBinary;
    mock.nativeModule.sendBinary = vi.fn((id: number, bytes: Uint8Array) => {
      origSendBinary(id, bytes);
      queueMicrotask(() => {
        const opened = openFrame({
          frame: bytes,
          key: schedule!.mobileToDesktopKey,
          sessionId: schedule!.sessionId,
          direction: "mobile-to-desktop",
          payloadKind: "binary",
          expectedCounter: inboundCounter++,
        })!;
        // Reassemble 0x66 fragmented frame from phone.
        expect(opened[0]).toBe(0x66);
        const dv = new DataView(opened.buffer, opened.byteOffset, opened.byteLength);
        const total = dv.getUint32(4, true);
        const offset = dv.getUint32(8, true);
        const data = opened.subarray(12);
        if (!partial) partial = { bytes: new Uint8Array(total), received: 0 };
        partial.bytes.set(data, offset);
        partial.received += data.length;
        if (partial.received === total) {
          const complete = partial.bytes;
          partial = null;
          handleDecryptedRpc(id, new TextDecoder().decode(complete));
        }
      });
    });

    const client = new RelayClient({
      relay: { v: 1, directorUrl: "https://director.example", cellUrl: "https://relay.example", assignmentEpoch: 1, relayHostId: "relayHost0000001", e2eeFraming: 2 },
      credential: "invite-secret",
      credentialKind: "invite",
      deviceToken: "device-secret",
      desktopPublicKeyB64: encodeBase64(desktopKey.publicKey),
      createSocket: (url) => createTransportWebSocket(url, { platformOS: "ios", nativeModule: mock.nativeModule }),
    });

    const connecting = client.connect();
    mock.emit("open", { id: 1 });
    await connecting;
    expect(await client.reassemblesFragments()).toBe(true);

    // Send a large RPC payload (> RELAY_MESSAGE_BYTES_LIMIT) so RelayClient sends 0x66 binary fragments.
    const largeBlob = "A".repeat(RELAY_MESSAGE_BYTES_LIMIT + 4096);
    const response = await client.request<{ echoedLength: number; tail: string }>("blob.echo", { blob: largeBlob });
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.value.echoedLength).toBe(largeBlob.length);
      expect(response.value.tail.length).toBe(RELAY_MESSAGE_BYTES_LIMIT + 1024);
    }
    expect(mock.sentBinary.length).toBeGreaterThan(1);

    // Subscribe to binary terminal stream over TxWebSocket.
    const packets: unknown[] = [];
    client.subscribeStream("terminal.subscribe", { sessionId: "s1", tabId: "t1" }, (pkt) => packets.push(pkt));
    await vi.waitFor(() =>
      expect(packets).toContainEqual({ type: "data", streamId: 42, seq: 1, chunk: "binary-tty-chunk" }),
    );

    // Verify native close propagates cleanly as RelayOuterError.
    let disconnectCause: Error | undefined;
    client.subscribeState((state, cause) => {
      if (state === "disconnected") disconnectCause = cause;
    });
    mock.emit("close", { id: 1, code: 4408, reason: "idle", wasClean: true });
    expect(disconnectCause).toBeInstanceOf(RelayOuterError);
    expect((disconnectCause as RelayOuterError).code).toBe(4408);
  });

  it("forwards namespaced 'wsError' and legacy 'error' native events without dropping errors", () => {
    const mock = createMockNativeWebSocketModule();
    const seen: string[] = [];
    const socket = createTransportWebSocket("wss://relay.terminalx.dev/v1/connect/h4", {
      platformOS: "ios",
      nativeModule: mock.nativeModule,
    });
    socket.onerror = (event) => {
      seen.push((event as unknown as { message?: string }).message ?? "");
    };
    mock.emit("wsError", { id: 1, message: "namespaced socket error" });
    mock.emit("error", { id: 1, message: "legacy socket error" });
    mock.emit("error", null);
    mock.emit("error", { error: "network", message: "foreign speech error without id" });
    mock.emit("wsError", { id: 99, message: "other socket error" });
    expect(seen).toEqual(["namespaced socket error", "legacy socket error"]);
  });
});
