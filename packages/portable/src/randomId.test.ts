import { afterEach, describe, expect, it } from "vitest";
import { randomUuid } from "./randomId";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUuid", () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");

  afterEach(() => {
    if (originalCrypto) {
      Object.defineProperty(globalThis, "crypto", originalCrypto);
    } else {
      delete (globalThis as { crypto?: unknown }).crypto;
    }
  });

  it("returns a valid RFC 4122 v4 UUID with standard Web Crypto", () => {
    expect(randomUuid()).toMatch(UUID_V4_RE);
  });

  it("falls back cleanly when globalThis.crypto is unavailable (React Native Hermes)", () => {
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const first = randomUuid();
    const second = randomUuid();
    expect(first).toMatch(UUID_V4_RE);
    expect(second).toMatch(UUID_V4_RE);
    expect(first).not.toBe(second);
  });
});
