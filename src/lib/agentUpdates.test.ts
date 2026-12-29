import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRelease } from "./agentUpdates";
import type { SessionEntry } from "@/types/session";

const invoke = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, heard: (event: { payload: unknown }) => void) => { events.set(name, heard); return () => {}; } }));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ sessions: [], harnesses: [] }), refreshHarnesses: vi.fn() }));
vi.mock("@/lib/tabViews", () => ({ startTabAgent: vi.fn() }));

const release = (harness: string, more: Partial<AgentRelease> = {}): AgentRelease => ({
  harness, name: harness, installed: "1.0.0", latest: "1.1.0", behind: true,
  offer: { action: "run", command: `${harness} update`, installedWith: null, inPlace: false }, ...more,
});
const inPlace = { action: "run" as const, command: "npm install -g", installedWith: "npm", inPlace: true };
type Ended = { ok: boolean; version: string | null; reason: string | null; output: string };

let releases: AgentRelease[];
/** Updates asked of the backend, each answered by the test. */
let running: { harness: string; end: (outcome: Partial<Ended>) => void }[];
let openTabs: Record<string, number>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  localStorage.clear();
  events.clear();
  releases = [release("claude"), release("codex")];
  running = [];
  openTabs = {};
  invoke.mockReset().mockImplementation((command: string, args: { harness?: string; enabled?: boolean } = {}) => {
    switch (command) {
      case "agent_updates_check": return Promise.resolve(releases);
      case "agent_update_run": return new Promise((resolve) => running.push({ harness: args.harness!, end: (outcome) => resolve({ ok: true, version: "1.1.0", reason: null, output: "", ...outcome }) }));
      case "agent_login_tabs": return Promise.resolve(Array.from({ length: openTabs[args.harness!] ?? 0 }, () => ({})));
      case "check_agent_readiness": return Promise.resolve({ state: "ready", checkedAt: null, version: "1.1.0" });
      case "data_privacy_status": return Promise.resolve({ enabled: args.enabled ?? privacy, managed: false });
      default: return Promise.resolve(null);
    }
  });
  privacy = false;
});
afterEach(() => vi.useRealTimers());
let privacy = false;

const flush = () => vi.advanceTimersByTimeAsync(0);
const load = () => import("./agentUpdates");
const phases = (updates: Awaited<ReturnType<typeof load>>) => updates.getAgentUpdates().runs.map((run) => `${run.release.harness}:${run.phase}`);
const working = (harness: string, count: number, status = "in_progress") => [{ id: "s", archived: false, tabs: Array.from({ length: count }, (_, index) => ({ id: `t${index}`, harness, status })) }] as unknown as SessionEntry[];

it("offers what is behind once, stays away after Later, and comes back for a newer release a day later", async () => {
  const updates = await load();
  await updates.checkAgentUpdates();
  expect(updates.getAgentUpdates().card).toBe(true);
  updates.dismissAgentUpdates();
  expect(updates.getAgentUpdates().card).toBe(false);
  expect(updates.availableUpdates()).toHaveLength(2);

  // The same releases never bring it back, not even after a restart.
  await vi.advanceTimersByTimeAsync(48 * 60 * 60_000);
  vi.resetModules();
  const later = await load();
  await later.checkAgentUpdates();
  expect(later.getAgentUpdates().card).toBe(false);

  // A newer one does at once when a day has passed.
  releases = [release("claude", { latest: "1.2.0" })];
  await later.checkAgentUpdates();
  expect(later.getAgentUpdates().card).toBe(true);
  later.dismissAgentUpdates();

  // And within the day it waits for the rest of it.
  releases = [release("claude", { latest: "1.3.0" })];
  await later.checkAgentUpdates();
  expect(later.getAgentUpdates().card).toBe(false);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(later.getAgentUpdates().card).toBe(true);
});

it("keeps the card away while Settings lists the same updates", async () => {
  const updates = await load();
  await updates.checkAgentUpdates();
  const leave = updates.listAgentUpdates();
  expect(updates.getAgentUpdates().card).toBe(false);
  leave();
  expect(updates.getAgentUpdates().card).toBe(true);
});

it("offers nothing for an agent only the reader can update", async () => {
  releases = [release("codex", { offer: null }), release("claude", { behind: false, offer: null })];
  const updates = await load();
  await updates.checkAgentUpdates();
  expect(updates.availableUpdates()).toEqual([]);
  expect(updates.getAgentUpdates().card).toBe(false);
});

it("updates one agent after the other, then says so and goes by itself", async () => {
  openTabs = { claude: 2 };
  const updates = await load();
  await updates.checkAgentUpdates();
  updates.updateAgents(["claude", "codex"]);
  await flush();
  expect(phases(updates)).toEqual(["claude:running", "codex:queued"]);
  expect(running.map((run) => run.harness)).toEqual(["claude"]);

  events.get("agent_update_progress")!({ payload: { harness: "claude", line: "Downloading" } });
  expect(updates.getAgentUpdates().runs[0]).toMatchObject({ line: "Downloading" });

  running[0].end({});
  await flush();
  expect(phases(updates)).toEqual(["claude:done", "codex:running"]);
  expect(updates.getAgentUpdates().runs[0]).toMatchObject({ version: "1.1.0", openTabs: 2 });
  running[1].end({});
  await flush();
  expect(phases(updates)).toEqual(["claude:done", "codex:done"]);
  expect(updates.availableUpdates()).toEqual([]);
  await vi.advanceTimersByTimeAsync(updates.DONE_MS);
  expect(updates.getAgentUpdates()).toMatchObject({ runs: [], card: false });
});

it("lets an update that replaces a working tab's files wait for its turn, and others go first", async () => {
  releases = [release("codex", { offer: inPlace }), release("claude")];
  const updates = await load();
  const { syncSessionActivity } = await import("./idleUpdate");
  updates.startAgentUpdateChecks();
  syncSessionActivity(working("codex", 2));
  await updates.checkAgentUpdates();
  updates.updateAgents(["codex", "claude"]);
  await flush();
  expect(phases(updates)).toEqual(["codex:queued", "claude:running"]);
  expect(updates.waitsForTabs(updates.getAgentUpdates().runs[0])).toBe(2);
  running[0].end({});
  await flush();
  expect(phases(updates)).toEqual(["codex:queued", "claude:done"]);

  syncSessionActivity(working("codex", 0));
  await flush();
  expect(phases(updates)).toEqual(["codex:running", "claude:done"]);
});

it("waits for a tab that waits for an answer too: its turn goes on once it has one", async () => {
  releases = [release("codex", { offer: inPlace })];
  const updates = await load();
  const { syncSessionActivity } = await import("./idleUpdate");
  updates.startAgentUpdateChecks();
  syncSessionActivity(working("codex", 1, "waiting"));
  await updates.checkAgentUpdates();
  updates.updateAgents(["codex"]);
  await flush();
  expect(phases(updates)).toEqual(["codex:queued"]);
  expect(updates.waitsForTabs(updates.getAgentUpdates().runs[0])).toBe(1);

  syncSessionActivity(working("codex", 1, "completed"));
  await flush();
  expect(phases(updates)).toEqual(["codex:running"]);
});

it("starts a waiting update when told not to wait", async () => {
  releases = [release("codex", { offer: inPlace })];
  const updates = await load();
  const { syncSessionActivity } = await import("./idleUpdate");
  syncSessionActivity(working("codex", 1));
  await updates.checkAgentUpdates();
  updates.updateAgents(["codex"]);
  await flush();
  expect(running).toEqual([]);
  updates.updateAgentNow("codex");
  await flush();
  expect(phases(updates)).toEqual(["codex:running"]);
});

it("goes on when the card is closed, and brings it back for a failure only", async () => {
  const updates = await load();
  await updates.checkAgentUpdates();
  updates.updateAgents(["claude", "codex"]);
  await flush();
  updates.dismissAgentUpdates();
  expect(updates.getAgentUpdates().card).toBe(false);
  running[0].end({});
  await flush();
  expect(updates.getAgentUpdates().card).toBe(false);
  running[1].end({ ok: false, version: "1.0.0", reason: "Still on 1.0.0.", output: "npm error" });
  await flush();
  expect(updates.getAgentUpdates().card).toBe(true);
  expect(updates.getAgentUpdates().runs.at(-1)).toMatchObject({ phase: "failed", reason: "Still on 1.0.0.", output: "npm error" });

  // It stays until it is closed, and can be tried again.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(updates.getAgentUpdates().card).toBe(true);
  updates.updateAgents(["codex"]);
  await flush();
  expect(running).toHaveLength(3);
});

it.each([
  ["no longer starts", []],
  ["was updated by hand", [release("claude", { installed: "1.1.0", behind: false, offer: null })]],
])("tries a failed update again though the agent %s since", async (_, now) => {
  releases = [release("claude")];
  const updates = await load();
  await updates.checkAgentUpdates();
  updates.updateAgents(["claude"]);
  await flush();
  running[0].end({ ok: false, version: null, reason: "It did not start.", output: "" });
  await flush();
  releases = now;
  await updates.checkAgentUpdates();
  expect(updates.availableUpdates()).toEqual([]);

  const failed = updates.getAgentUpdates().runs[0];
  updates.retryAgentUpdate(failed.release);
  await flush();
  expect(running).toHaveLength(2);
  running[1].end({});
  await flush();
  expect(phases(updates)).toEqual(["claude:done"]);
});

it("reads the releases again when an update finished during the look-up", async () => {
  const updates = await load();
  await updates.checkAgentUpdates();
  updates.updateAgents(["claude"]);
  await flush();
  let answer!: (value: AgentRelease[]) => void;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  const looking = updates.checkAgentUpdates();
  running[0].end({});
  await flush();
  const old = releases;
  releases = [release("claude", { installed: "1.1.0", behind: false, offer: null }), release("codex")];
  answer(old);
  await looking;
  expect(updates.availableUpdates().map((update) => update.harness)).toEqual(["codex"]);
});

it("looks by itself only while notices are on, and never in data privacy mode", async () => {
  const { setPrefs } = await import("./prefs");
  setPrefs({ agentUpdateNotices: false });
  const updates = await load();
  updates.startAgentUpdateChecks();
  const looks = () => invoke.mock.calls.filter(([command]) => command === "agent_updates_check").length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(looks()).toBe(0);

  // Asked for in Settings it looks, and still raises no card.
  await updates.checkAgentUpdates({ fresh: true });
  expect(looks()).toBe(1);
  expect(updates.getAgentUpdates().card).toBe(false);

  setPrefs({ agentUpdateNotices: true });
  await flush();
  expect(looks()).toBe(2);
  expect(updates.getAgentUpdates().card).toBe(true);

  privacy = true;
  await (await import("./dataPrivacy")).refreshDataPrivacy();
  expect(updates.getAgentUpdates()).toMatchObject({ releases: [], card: false });
  await updates.checkAgentUpdates({ fresh: true });
  updates.updateAgents(["claude"]);
  expect(looks()).toBe(2);
  expect(running).toEqual([]);
});
