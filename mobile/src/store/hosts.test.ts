import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());
/** Keychain keys whose reads fail (a locked or busy keychain). */
const failingReads = vi.hoisted(() => new Set<string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void storage.set(key, value),
    removeItem: async (key: string) => void storage.delete(key),
  },
}));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => {
    if (failingReads.has(key)) throw new Error("keychain read failed");
    return storage.get(`secure:${key}`) ?? null;
  },
  setItemAsync: async (key: string, value: string) => void storage.set(`secure:${key}`, value),
  deleteItemAsync: async (key: string) => void storage.delete(`secure:${key}`),
}));
vi.mock("../data/transcript-cache", () => ({ clearTranscriptCaches: async () => undefined }));

const { HOSTS_KEY, UNREADABLE_HOSTS_KEY, readHostCredential, readHosts, removeHost, savePairedHost, setHostNames, writeHostCredential } = await import("./hosts");
type StoredHost = Awaited<ReturnType<typeof readHosts>>[number];

const host = (id: string, fields: Partial<StoredHost> = {}): StoredHost => ({
  id,
  label: "Paired computer",
  publicKeyB64: `key-${id}`,
  endpoint: "ws://192.0.2.4:6768",
  lastConnectedAt: 1,
  provenance: { kind: "explicit" },
  ...fields,
});
const credential = { v: 1 as const, deviceToken: "token" };
/** What a newer version might store: an entry this one cannot read. */
const future = { id: "host-future", label: "From a newer version", transport: "quic" };
const stored = () => JSON.parse(storage.get(HOSTS_KEY) ?? "[]") as unknown[];

beforeEach(() => {
  storage.clear();
  failingReads.clear();
});

describe("the phone's paired computers", () => {
  it("one unreadable host does not hide the others", async () => {
    storage.set(HOSTS_KEY, JSON.stringify([host("host-a"), future, host("host-b")]));
    expect((await readHosts()).map((item) => item.id)).toEqual(["host-a", "host-b"]);
  });

  it("saving a host keeps the others and an entry this version cannot read", async () => {
    storage.set(HOSTS_KEY, JSON.stringify([host("host-a"), future]));
    await savePairedHost(host("host-b"), credential);
    expect((await readHosts()).map((item) => item.id)).toEqual(["host-a", "host-b"]);
    expect(stored()).toContainEqual(future);
    await removeHost("host-a");
    expect((await readHosts()).map((item) => item.id)).toEqual(["host-b"]);
    expect(stored()).toContainEqual(future);
  });

  it("keeps a list that is not JSON aside before the first save over it", async () => {
    storage.set(HOSTS_KEY, "{not json");
    expect(await readHosts()).toEqual([]);
    await savePairedHost(host("host-a"), credential);
    expect(storage.get(UNREADABLE_HOSTS_KEY)).toBe("{not json");
    expect((await readHosts()).map((item) => item.id)).toEqual(["host-a"]);
  });

  it("two saves at once both land", async () => {
    await savePairedHost(host("host-a"), credential);
    await Promise.all([savePairedHost(host("host-b"), credential), setHostNames("host-a", { customName: "Studio" })]);
    const hosts = await readHosts();
    expect(hosts.map((item) => item.id).sort()).toEqual(["host-a", "host-b"]);
    expect(hosts.find((item) => item.id === "host-a")?.customName).toBe("Studio");
  });

  it("keeps a second list that is not JSON aside too, beside the first", async () => {
    storage.set(HOSTS_KEY, "{first");
    await savePairedHost(host("host-a"), credential);
    storage.set(HOSTS_KEY, "{second");
    await readHosts();
    await readHosts();
    await savePairedHost(host("host-b"), credential);
    expect(storage.get(UNREADABLE_HOSTS_KEY)).toBe("{first");
    const kept = [...storage.entries()].filter(([key]) => key.startsWith(UNREADABLE_HOSTS_KEY)).map(([, value]) => value);
    expect(kept.sort()).toEqual(["{first", "{second"]);
  });

  it("keeps a bounded number of unreadable lists, the first and the newest", async () => {
    for (let index = 0; index < 12; index++) {
      storage.set(HOSTS_KEY, `{broken ${index}`);
      await readHosts();
    }
    const kept = [...storage.entries()].filter(([key]) => key.startsWith(UNREADABLE_HOSTS_KEY)).map(([, value]) => value);
    expect(kept.length).toBeLessThanOrEqual(5);
    expect(kept).toContain("{broken 0");
    expect(kept).toContain("{broken 11");
  });
});

describe("a paired computer's stored credential", () => {
  const credentialKey = "secure:terminalx.mobile-relay.credentials.host-a";

  it("reads a damaged credential as none, and keeps it aside in the keychain", async () => {
    storage.set(credentialKey, "{not json");
    await expect(readHostCredential("host-a")).resolves.toBeNull();
    const aside = [...storage.entries()].filter(([key]) => key.startsWith(`${credentialKey}.`)).map(([key, value]) => [key.startsWith("secure:"), value]);
    expect(aside).toEqual([[true, "{not json"]]);
  });

  it("never writes over a kept copy whose read failed", async () => {
    const slot = "terminalx.mobile-relay.credentials.host-a.unreadable";
    storage.set(`secure:${slot}`, "{kept earlier");
    failingReads.add(slot);
    storage.set(credentialKey, "{damaged again");
    await expect(readHostCredential("host-a")).resolves.toBeNull();
    expect(storage.get(`secure:${slot}`)).toBe("{kept earlier");
    // The new damaged copy goes to a slot that read as free instead.
    expect([...storage.entries()].filter(([, value]) => value === "{damaged again").map(([key]) => key)).toContain(`secure:${slot}.1`);
  });

  it("still reads a good credential", async () => {
    await writeHostCredential("host-a", credential);
    await expect(readHostCredential("host-a")).resolves.toEqual(credential);
  });

  it("forgetting the computer deletes the credential kept aside", async () => {
    await savePairedHost(host("host-a"), credential);
    storage.set(credentialKey, "{not json");
    await readHostCredential("host-a");
    await removeHost("host-a");
    expect([...storage.keys()].filter((key) => key.startsWith(credentialKey))).toEqual([]);
  });
});
