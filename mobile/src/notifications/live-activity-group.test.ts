import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TxLiveActivitiesNativeModule } from "../../modules/tx-live-activities";
import { buildLiveActivityPayload, createLiveActivitiesController, type LiveActivitySessionInput } from "./live-activities";
import { groupLiveActivities, STALE_AFTER_MS, type GroupPayload } from "./live-activity-group";
import { defaultSettings, type LockScreenShow } from "./model";

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("./store", () => ({ loadNotificationSettings: async () => ({}) }));

class Native {
  started: GroupPayload[] = [];
  updated: GroupPayload[] = [];
  ended: string[] = [];
  endedAll = 0;
  dismissed = false;
  // On the prototype, as a native module has them.
  areActivitiesEnabled() { return true; }
  async startActivity(payload: Record<string, unknown>) { this.started.push(payload as unknown as GroupPayload); this.dismissed = false; return `activity-${this.started.length}`; }
  async updateActivity(_id: string, payload: Record<string, unknown>) { if (this.dismissed) return false; this.updated.push(payload as unknown as GroupPayload); return true; }
  async endActivity(id: string, policy: string) { this.ended.push(`${id} ${policy}`); return true; }
  async endAllActivities() { this.endedAll += 1; return 0; }
}

let native: Native;
let group: TxLiveActivitiesNativeModule;
const make = (sessionId: string, state: LiveActivitySessionInput["state"], shows: LockScreenShow = "everything") =>
  buildLiveActivityPayload({ sessionId, state, hostName: "Studio", projectName: "storefront", sessionTitle: `Work on ${sessionId}`, detail: `secret of ${sessionId}` }, shows, Date.now()) as unknown as Record<string, unknown>;
const last = () => native.updated.at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  native = new Native();
  group = groupLiveActivities(native as unknown as TxLiveActivitiesNativeModule);
});
afterEach(() => vi.useRealTimers());

describe("one live activity for every session", () => {
  it("starts one, however many sessions there are, and counts them", async () => {
    for (const id of ["a", "b", "c", "d"]) expect(await group.startActivity(make(id, "working"))).toBe(id);
    expect(native.started).toHaveLength(1);
    expect(last()).toMatchObject({ working: 4, waiting: 0 });
    expect(last().rows.map((row) => row.title)).toEqual(["Work on a", "Work on b", "Work on c"]);
  });

  it("is led by what has waited for the person the longest", async () => {
    await group.startActivity(make("a", "working"));
    await group.startActivity(make("b", "working"));
    vi.advanceTimersByTime(1000);
    await group.updateActivity("b", make("b", "needs_answer"));
    vi.advanceTimersByTime(1000);
    await group.updateActivity("a", make("a", "needs_approval"));
    expect(last()).toMatchObject({ sessionId: "b", waiting: 2, working: 0 });
    await group.endActivity("b", "immediate");
    expect(last()).toMatchObject({ sessionId: "a", waiting: 1, rows: [] });
    expect(native.ended).toEqual([]);
  });

  it("counts time from when the state began and not from the last update", async () => {
    const began = Date.now();
    await group.startActivity(make("a", "working"));
    vi.advanceTimersByTime(60_000);
    await group.updateActivity("a", make("a", "working"));
    expect(last().sinceMs).toBe(began);
    await group.updateActivity("a", make("a", "needs_approval"));
    expect(last().sinceMs).toBe(began + 60_000);
  });

  it("ends with the last session, and stops its clock", async () => {
    await group.startActivity(make("a", "working"));
    await group.startActivity(make("b", "working"));
    await group.endActivity("a", "default");
    await group.endActivity("b", "default");
    expect(native.ended).toEqual(["activity-1 default"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(await group.endActivity("b", "default")).toBe(false);
  });

  it("says when it may no longer be true, and asks the computer before that, but does not renew itself", async () => {
    const ask = vi.fn();
    group = groupLiveActivities(native as unknown as TxLiveActivitiesNativeModule, ask);
    await group.startActivity(make("a", "working"));
    const until = native.started[0].staleAtMs;
    expect(until).toBe(Date.now() + STALE_AFTER_MS);
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 60_000);
    expect(ask).toHaveBeenCalled();
    // No answer came: what is on the Lock Screen has run out, and nothing has said otherwise.
    expect(native.updated).toEqual([]);
    expect(until).toBeLessThan(Date.now());
  });

  it("is renewed by the computer's answer that nothing has changed, when that is due", async () => {
    await group.startActivity(make("a", "working"));
    await vi.advanceTimersByTimeAsync(60_000);
    await group.confirmActivity!("a", Date.now());
    expect(native.updated).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await group.confirmActivity!("a", Date.now());
    expect(last()).toMatchObject({ updatedAtMs: Date.now(), staleAtMs: Date.now() + STALE_AFTER_MS });
  });

  it("is no newer than the oldest thing on it", async () => {
    await group.startActivity(make("silent", "working"));
    const heard = Date.now();
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    await group.startActivity(make("b", "working"));
    expect(last().staleAtMs).toBe(heard + STALE_AFTER_MS);
  });

  it("passes on when the computer was heard, and a changed setting does not count as that", async () => {
    const controller = createLiveActivitiesController({ nativeModule: group, loadSettings: async () => defaultSettings() });
    const settings = { ...defaultSettings(), allow: true, sessions: "all" as const };
    const heard = Date.now();
    const sessions = [{ id: "a", title: "Work", branch: "work", project: "storefront", worktree: "/w", modified: "2026-12-11T10:25:00Z", tabs: [{ id: "t", harness: "claude", status: "in_progress" as const }] }];
    const sync = (heardAtMs: number) => controller.syncSessions({ hostId: "h", hostName: "Studio", sessions, heardAtMs, settings });
    await sync(heard);
    expect(native.started[0].staleAtMs).toBe(heard + STALE_AFTER_MS);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await controller.syncSettings({ ...settings, lockScreen: { ...settings.lockScreen, show: "sessionName" } });
    expect((native.updated.at(-1) ?? native.started.at(-1))!.staleAtMs).toBe(heard + STALE_AFTER_MS);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await sync(Date.now());
    expect((native.updated.at(-1) ?? native.started.at(-1))!.staleAtMs).toBe(Date.now() + STALE_AFTER_MS);
  });

  it("comes back whole when the person had dismissed it", async () => {
    await group.startActivity(make("a", "working"));
    await group.startActivity(make("b", "working"));
    native.dismissed = true;
    expect(await group.updateActivity("a", make("a", "needs_approval"))).toBe(false);
    await group.startActivity(make("a", "needs_approval"));
    expect(native.started.at(-1)).toMatchObject({ sessionId: "a", waiting: 1, working: 1 });
  });

  it("clears what an earlier run of the app left behind, once", async () => {
    await group.startActivity(make("a", "working"));
    await group.startActivity(make("b", "working"));
    expect(native.endedAll).toBe(1);
  });

  it("shows no more than the privacy level gave it", async () => {
    await group.startActivity(make("a", "needs_approval", "nothing"));
    await group.startActivity(make("b", "working", "nothing"));
    expect(JSON.stringify([...native.started, ...native.updated])).not.toMatch(/Work on|storefront|Studio|secret/);
    expect(last().rows).toEqual([]);
    const named = groupLiveActivities((native = new Native()) as unknown as TxLiveActivitiesNativeModule);
    await named.startActivity(make("a", "needs_approval", "sessionName"));
    await named.startActivity(make("b", "working", "sessionName"));
    expect(JSON.stringify([...native.started, ...native.updated])).not.toMatch(/storefront|Studio|secret/);
    expect(last().rows).toHaveLength(2);
  });

  it("never names a computer in what stays fixed on the Lock Screen", async () => {
    await group.startActivity(make("a", "working"));
    expect(native.started[0].hostName).toBe("TerminalX");
  });
});
