import { beforeEach, expect, it, vi } from "vitest";
import type { CloudSession } from "../auth/protocol";
import type { AccountHost } from "./account-client";
import { ACCOUNT_PAIRING_CAPABILITY, hostIdForPublicKey } from "./contracts";
import { PairingFailure } from "./errors";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const state = vi.hoisted(() => ({ pair: vi.fn(), consume: vi.fn(async () => undefined), revoke: vi.fn(async () => undefined), removeHost: vi.fn(async () => undefined) }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined } }));
vi.mock("expo-crypto", () => ({ getRandomBytesAsync: async (length: number) => new Uint8Array(length).fill(7), randomUUID: () => "request" }));
vi.mock("../store/hosts", () => ({ removeHost: state.removeHost, removeAutomaticHosts: vi.fn() }));
vi.mock("./installation", () => ({ loadOrCreateInstallation: async () => ({ userId: "user", clientInstallationId: "phone" }), signGrantRequest: () => "signed", registrationProof: vi.fn(), readInstallation: vi.fn(), clearInstallation: vi.fn() }));
vi.mock("./hpke", () => ({ openAccountPairingEnvelope: () => new TextEncoder().encode(JSON.stringify({
  v: 2, endpoint: "ws://192.168.1.10:6768", directEndpoints: ["ws://192.168.1.10:6768"], deviceToken: "a".repeat(43), publicKeyB64: KEY,
  pairedDeviceId: "b".repeat(32), scope: "mobile", identityMode: "authenticate",
})) }));
vi.mock("./pair", () => ({ pairFromOffer: state.pair }));
vi.mock("./account-client", () => ({ AccountPairingClient: class {
  requestGrant = async () => ({ state: "granted", expiresAt: new Date(Date.now() + 300_000).toISOString(), clientInstallationId: "phone", grantRequestId: "request", envelope: { encapsulatedKey: "", ciphertext: "", associatedData: "" } });
  consume = state.consume;
  revoke = state.revoke;
} }));

const { NOT_LET_IN, pairDiscoveredMachine } = await import("./account");
const session = { accessToken: "a", refreshToken: "r", expiresAt: 0, user: { userId: "user", email: "person@example.com" } } as CloudSession;
const host = { hostId: hostIdForPublicKey(KEY)!, displayName: "Studio", hostPublicKeyB64: KEY, bindingGeneration: 1, capabilities: [ACCOUNT_PAIRING_CAPABILITY], reachability: "live" } as AccountHost;

beforeEach(() => { for (const mock of Object.values(state)) mock.mockClear(); });

it("tells the person what to compare while the computer asks about this phone", async () => {
  state.pair.mockResolvedValueOnce(undefined);
  const onProgress = vi.fn();
  await pairDiscoveredMachine(session, host, onProgress);
  expect(state.pair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ onProgress, provenance: { kind: "automatic", userId: "user" } }));
  expect(state.consume).toHaveBeenCalledTimes(1);
});

it("says what to do when the computer did not let it in, without a word of a code to make anew, and gives the grant back", async () => {
  state.pair.mockRejectedValueOnce(new PairingFailure("approval"));
  await expect(pairDiscoveredMachine(session, host)).rejects.toThrow(NOT_LET_IN);
  expect(state.consume).not.toHaveBeenCalled();
  expect(state.revoke).toHaveBeenCalledTimes(1);
  expect(state.removeHost).toHaveBeenCalledExactlyOnceWith(host.hostId);
  // Any other failure keeps its own words.
  state.pair.mockRejectedValueOnce(new PairingFailure("transport"));
  await expect(pairDiscoveredMachine(session, host)).rejects.toThrow("Couldn’t establish a secure connection");
});
