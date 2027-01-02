import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const places = vi.hoisted(() => ({
  machines: { ready: true, error: null as string | null, machines: [] as { machineId: string; name: string }[], states: {} as Record<string, { state: string }>, connections: {}, attachErrors: {} },
  catalog: { orgs: {} as Record<string, { workspaces: { workspace: { id: string; name: string; state: string; deletedAt?: number } }[] }> },
}));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => places.machines,
  subscribeMachineConnections: () => () => {},
  machineConnection: (store: typeof places.machines, id: string) => ({ machine: store.machines.find((machine) => machine.machineId === id) ?? null, state: store.states[id] ?? { state: "idle" }, connection: null, attachError: null }),
}));
vi.mock("@/lib/cloudCatalog", () => ({ getCloudCatalog: () => places.catalog, subscribeCloudCatalog: () => () => {} }));

const { placeStop, resetClock, stopText, stopWord, usageLimitOf } = await import("./botStops");

const NOW = new Date(2026, 5, 10, 9, 0).getTime();
const HOUR = 3_600_000;
type Tab = { status?: string; usageLimit?: { resetsAtMs?: number } };
const session = (id: string, tabs: Tab[], extra = {}) => ({ id, archived: false, tabs: tabs.map((tab, i) => ({ id: `${id}-${i}`, status: "completed", ...tab })), ...extra }) as unknown as SessionEntry;

afterEach(() => {
  places.machines = { ready: true, error: null, machines: [], states: {}, connections: {}, attachErrors: {} };
  places.catalog = { orgs: {} };
});

describe("the usage limit a bot's agent stopped at", () => {
  it("is the one that resets last, with the chat it was in", () => {
    const limit = usageLimitOf([session("a", [{ usageLimit: { resetsAtMs: NOW + HOUR } }]), session("b", [{}, { usageLimit: { resetsAtMs: NOW + 2 * HOUR } }]), session("gone", [{ usageLimit: {} }], { archived: true })]);
    expect(limit).toEqual({ resetsAt: NOW + 2 * HOUR, sessionId: "b", tabId: "b-1" });
    expect(usageLimitOf([session("a", [{ usageLimit: { resetsAtMs: NOW } }]), session("b", [{ usageLimit: {} }])])?.resetsAt).toBeNull();
    expect(usageLimitOf([session("a", [{}])])).toBeNull();
  });

  it("is none while another of its sessions is at work: the agent has room", () => {
    expect(usageLimitOf([session("a", [{ usageLimit: { resetsAtMs: NOW + HOUR } }]), session("b", [{ status: "in_progress" }])])).toBeNull();
  });

  it("names the time it resets, with the day when that is not today", () => {
    expect(resetClock(NOW + HOUR, NOW)).toBe(new Date(NOW + HOUR).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    expect(resetClock(NOW + 48 * HOUR, NOW)).toContain(new Date(NOW + 48 * HOUR).toLocaleDateString([], { weekday: "short" }));
    expect(stopWord({ kind: "limit", resetsAt: NOW + HOUR, sessionId: "a", tabId: "t" }, NOW)).toMatch(/^Limit until 10[:.]00/);
    expect(stopWord({ kind: "limit", resetsAt: null, sessionId: "a", tabId: "t" }, NOW)).toBe("Usage limit reached");
  });
});

describe("the computer a bot lives on", () => {
  const machine = (state: string) => { places.machines = { ...places.machines, machines: [{ machineId: "m1", name: "Studio" }], states: { m1: { state } } }; return placeStop("machine:m1"); };

  it("says nothing while it is reached, or not known yet", () => {
    expect(placeStop("thisMac")).toBeNull();
    for (const state of ["idle", "connecting", "direct", "relay", "updating"]) expect(machine(state)).toBeNull();
    places.machines = { ...places.machines, ready: false, machines: [] };
    expect(placeStop("machine:m1")).toBeNull();
    expect(placeStop("cloud:org:w1")).toBeNull();
  });

  it("says in words that a machine is away, and why", () => {
    expect(stopWord(machine("offline")!)).toBe("Offline");
    expect(stopWord(machine("reconnecting")!)).toBe("Offline, reconnecting");
    expect(stopText(machine("offline")!, "Kestrel").title).toBe("Studio is offline");
    expect(stopText(machine("accessRemoved")!, "Kestrel").title).toBe("Studio removed this computer's access");
    places.machines = { ...places.machines, machines: [] };
    expect(stopWord(placeStop("machine:m1")!)).toBe("No longer paired");
  });

  it("says so of a cloud VM that is stopped, archived or deleted", () => {
    const vm = (state: string, extra = {}) => { places.catalog = { orgs: { org: { workspaces: [{ workspace: { id: "w1", name: "Build VM", state, ...extra } }] } } }; return placeStop("cloud:org:w1"); };
    expect(vm("ready")).toBeNull();
    expect(vm("provisioning")).toBeNull();
    expect(stopWord(vm("suspended")!)).toBe("VM stopped");
    expect(stopText(vm("suspended")!, "Kestrel")).toEqual({ title: "Build VM is stopped", body: "Kestrel lives there and cannot work until the VM is awake." });
    expect(stopWord(vm("ready", { deletedAt: 1 })!)).toBe("VM deleted");
  });
});
