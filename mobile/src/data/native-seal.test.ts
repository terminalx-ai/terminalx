import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** The phone's own module, by Node's: AES-256-GCM and SHA-256, as iOS and Android have them. */
const native = vi.hoisted(() => ({ there: true, bytesOnly: false, roomForTag: false, calls: [] as string[] }));
vi.mock("expo-crypto", () => {
  const known = () => { if (!native.there) throw new Error("not in this build"); };
  class AESEncryptionKey { constructor(readonly raw: Uint8Array) {} static async import(raw: Uint8Array) { known(); return new AESEncryptionKey(raw); } }
  class AESSealedData {
    constructor(readonly iv: Uint8Array, readonly body: Buffer) {}
    static fromParts(iv: Uint8Array, body: string) { known(); return new AESSealedData(iv, Buffer.from(body, "base64")); }
    // As the module's Swift and Kotlin do it, not as its types say: they read `outputFormat`, and give bytes for anything else.
    async ciphertext(options?: { outputFormat?: string }) { return options?.outputFormat === "base64" ? this.body.toString("base64") : new Uint8Array(this.body); }
    async combined(format?: string) { const all = Buffer.concat([this.iv, this.body]); return native.bytesOnly || format !== "base64" ? new Uint8Array(all) : all.toString("base64"); }
  }
  return {
    getRandomBytes: (length: number) => new Uint8Array(length).map(() => Math.floor(Math.random() * 256)), AESEncryptionKey, AESSealedData,
    async aesEncryptAsync(plain: Uint8Array, key: AESEncryptionKey, options: { nonce: { bytes: Uint8Array }; additionalData: Uint8Array }) {
      native.calls.push("seal");
      const cipher = createCipheriv("aes-256-gcm", key.raw, options.nonce.bytes); cipher.setAAD(options.additionalData);
      return new AESSealedData(options.nonce.bytes, Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]));
    },
    async aesDecryptAsync(sealed: AESSealedData, key: AESEncryptionKey, options: { additionalData: Uint8Array }) {
      native.calls.push("open");
      const open = createDecipheriv("aes-256-gcm", key.raw, sealed.iv); open.setAAD(options.additionalData); open.setAuthTag(sealed.body.subarray(-16));
      const text = Buffer.concat([open.update(sealed.body.subarray(0, -16)), open.final()]);
      // `Cipher.getOutputSize` counts the tag in on Android 7 to 9, and the module answers with the whole buffer.
      return new Uint8Array(native.roomForTag ? Buffer.concat([text, Buffer.alloc(16)]) : text);
    },
    CryptoDigestAlgorithm: { SHA256: "SHA-256" }, CryptoEncoding: { HEX: "hex" },
    async digestStringAsync(_: string, value: string) { known(); return createHash("sha256").update(value, "utf8").digest("hex").toUpperCase(); },
  };
});

import { openLocalStringWithKey, openLongStringWithKey, sealLocalStringWithKey, sealLongStringWithKey } from "./local-crypto";
import { nativeSha256 } from "./native-seal";

const key = new Uint8Array(32).map((_, i) => i * 7 % 256);
const long = JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ i, text: `Zeile ${i}: größer ✓ 日本` })));
beforeEach(() => { native.there = true; native.bytesOnly = false; native.roomForTag = false; native.calls = []; });
afterEach(() => vi.restoreAllMocks());

it("reads what JavaScript sealed and JavaScript reads what it sealed, so chats saved before stay readable", async () => {
  const mine = await sealLongStringWithKey(key, long, "chunk");
  expect(native.calls).toEqual(["seal"]);
  expect(openLocalStringWithKey(key, mine, "chunk")).toBe(long);
  expect(await openLongStringWithKey(key, mine, "chunk")).toBe(long);
  expect(await openLongStringWithKey(key, sealLocalStringWithKey(key, long, "chunk"), "chunk")).toBe(long);
  expect(native.calls).toEqual(["seal", "open", "open"]);
});

it("refuses a value that was changed, moved to another place or sealed with another key", async () => {
  const sealed = await sealLongStringWithKey(key, long, "chunk");
  const at = sealed.length - 40;
  const changed = sealed.slice(0, at) + (sealed[at] === "A" ? "B" : "A") + sealed.slice(at + 1);
  expect(await openLongStringWithKey(key, changed, "chunk")).toBeNull();
  expect(await openLongStringWithKey(key, sealed, "another")).toBeNull();
  expect(await openLongStringWithKey(new Uint8Array(32), sealed, "chunk")).toBeNull();
  expect(await openLongStringWithKey(key, long, "chunk")).toBeNull();
});

it("works in JavaScript in a build without the module, and for a short value", async () => {
  expect(openLocalStringWithKey(key, await sealLongStringWithKey(key, "short", "chunk"), "chunk")).toBe("short");
  expect(native.calls).toEqual([]);
  native.there = false;
  const sealed = await sealLongStringWithKey(key, long, "chunk");
  expect(await openLongStringWithKey(key, sealed, "chunk")).toBe(long);
  expect(await nativeSha256(long)).toBeNull();
  native.there = true;
  expect(await nativeSha256(long)).toBe(createHash("sha256").update(long, "utf8").digest("hex"));
});

it("reads a saved chat where the system's answer has room for the tag behind the text", async () => {
  native.roomForTag = true;
  for (const text of [long, long + "a", long + "ab"]) expect(await openLongStringWithKey(key, await sealLongStringWithKey(key, text, "chunk"), "chunk")).toBe(text);
  expect(native.calls).toEqual(["seal", "open", "seal", "open", "seal", "open"]);
});

it("saves as the build before it does, which reads only base64 as in a URL and without padding", async () => {
  for (const text of [long, long + "a", long + "ab"]) expect(JSON.parse(await sealLongStringWithKey(key, text, "chunk")).ct).toMatch(/^[A-Za-z0-9_-]+$/);
});

it("never saves what cannot be read back, whatever the module answers with", async () => {
  native.bytesOnly = true;
  const sealed = await sealLongStringWithKey(key, long, "chunk");
  expect(typeof JSON.parse(sealed).ct).toBe("string");
  expect(openLocalStringWithKey(key, sealed, "chunk")).toBe(long);
});
