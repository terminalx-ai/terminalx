import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import { wireAutomation, wirePipeline } from "@/test/fakeAutomationMachine";

// The three places are replaced where this store reads them; the rule that files a ticket is the real one.
const m = vi.hoisted(() => {
  const store = <T,>(value: T) => {
    const listeners = new Set<() => void>();
    return { value, listeners, subscribe: (fn: () => void) => { listeners.add(fn); return () => void listeners.delete(fn); }, set(next: T) { this.value = next; for (const fn of [...listeners]) fn(); } };
  };
  return {
    account: store({ status: null as unknown }), privacy: store({ ready: true, enabled: false }),
    automations: store({ loaded: true, automations: [] as unknown[], runs: {} as Record<string, unknown[]> }),
    pipelines: store([] as unknown[]), machines: store({ machines: {} as Record<string, unknown> }), connections: store({ ready: true, error: null, states: {} as Record<string, unknown>, machines: [] as unknown[], connections: {} as Record<string, unknown> }),
    loadRuns: vi.fn(), list: vi.fn(), detail: vi.fn(), connected: vi.fn(() => null as unknown), events: new Map<string, () => void>(),
  };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name: string, fn: () => void) => { m.events.set(name, fn); return () => void m.events.delete(name); }) }));
vi.mock("@/lib/account", () => ({ getAccount: () => m.account.value, subscribeAccount: m.account.subscribe }));
vi.mock("@/lib/dataPrivacy", () => ({ getDataPrivacy: () => m.privacy.value, subscribeDataPrivacy: m.privacy.subscribe }));
vi.mock("@/lib/api", () => ({ api: { cloudAutomations: m.list, cloudAutomation: m.detail } }));
vi.mock("@/lib/automations", () => ({ getAutomationStore: () => m.automations.value, subscribeAutomationStore: m.automations.subscribe, loadAutomationRuns: m.loadRuns }));
vi.mock("@/lib/cloudCatalog", () => ({
  cloudOrgArg: (id: string) => id,
  liveCloudOrgIds: (status: AccountStatus) => (m.privacy.value.enabled || status.state !== "signed-in" ? [] : (status.organizations ?? []).map((org) => org.id)),
}));
vi.mock("@/lib/cloudConnections", () => ({ connectedCloudClient: m.connected }));
vi.mock("@/lib/issuePipeline", () => ({ getIssuePipelines: () => m.pipelines.value, subscribeIssuePipelines: m.pipelines.subscribe }));
vi.mock("@/lib/machineAutomations", () => ({ AUTOMATIONS_CAPABILITY: "automations/1", getMachineAutomations: () => m.machines.value, subscribeMachinePipelines: m.machines.subscribe }));
vi.mock("@/lib/machineConnections", () => ({ getMachineConnections: () => m.connections.value, subscribeMachineConnections: m.connections.subscribe }));

const REPO = "https://github.com/acme/shop";
const NOW = Date.parse("2026-11-12T18:40:00Z");
const issue = (number: number) => ({ provider: "github", id: String(number), identifier: `#${number}`, title: `Ticket ${number}`, url: `${REPO}/issues/${number}` });
const signedIn = (...ids: string[]) => ({ status: { state: "signed-in", identity: { email: "ada@example.com" }, context: { account: "a" }, organizations: ids.map((id) => ({ id })) } });
const automation = (id: string, change: object = {}) => ({ id, name: id, state: "active", githubTrigger: { event: "issueReady" }, tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0 }, spend: { currency: "USD", last24hMicros: 0, monthMicros: 0 }, lastRun: null, ...change });
const cloudRun = (number: number, change: object = {}) => ({ id: `run-${number}`, state: "working", phase: "working", scheduledFor: NOW - 60_000, startedAt: NOW - 50_000, workspaceId: `w${number}`, sessionId: `s${number}`, issue: { number, title: `Ticket ${number}`, url: `${REPO}/issues/${number}` }, ...change });
const merged = (number: number) => cloudRun(number, { state: "completed", phase: "merged", finishedAt: NOW - 1_000, awake: false });
const localRun = (number: number, change: object = {}) => ({ runId: `r${number}`, runNumber: number, automationId: "local", status: "running", issue: issue(number), startedAt: "2026-11-12T18:30:00Z", sessionId: `l${number}`, ...change });

let store: typeof import("./tickets");
const show = () => renderHook(() => store.useTickets());
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const cards = () => store.getTickets().cards.map((card) => `${card.place.kind} ${card.issue?.identifier} ${card.column}`);
const unread = () => store.getTickets().unread.map(({ place, why }) => `${place.kind}${place.id && ` ${place.id}`} ${why}`);
const hide = (hidden: boolean) => {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW });
  vi.resetModules();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  for (const each of [m.account, m.privacy, m.automations, m.pipelines, m.machines, m.connections]) each.listeners.clear();
  m.account.value = signedIn("org") as never;
  m.privacy.value = { ready: true, enabled: false };
  m.automations.value = { loaded: true, automations: [], runs: {} };
  m.pipelines.value = [];
  m.machines.value = { machines: {} };
  localStorage.clear();
  m.connections.value = { ready: true, error: null, states: {}, machines: [], connections: {} };
  m.loadRuns.mockReset().mockResolvedValue([]);
  m.list.mockReset().mockResolvedValue({ schedules: [automation("a")] });
  m.detail.mockReset().mockResolvedValue({ runs: [cloudRun(2)] });
  m.connected.mockReset().mockReturnValue(null);
  store = await import("./tickets");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("three places in one list", () => {
  it("has this computer's tickets, a machine's and the cloud's, each where its own run stands", async () => {
    m.automations.value = { loaded: true, automations: [{ id: "local", issueTrigger: {} }, { id: "nightly" }], runs: { local: [localRun(12)], nightly: [localRun(99)] } };
    m.connections.value = { ...m.connections.value, machines: [{ machineId: "srv" }] };
    m.machines.value = { machines: { srv: { source: "live", runsRead: true, error: null, syncedAt: NOW, automations: [wireAutomation("A")], runs: { A: [localRun(6, { status: "completed", awaitsPipeline: "p6" })] }, pipelines: [{ ...wirePipeline("p6", "readyToMerge", "2026-11-12T18:35:00Z"), issue: issue(6) }] } } };
    show();
    await settle();
    expect(cards()).toEqual(["here #12 working", "machine #6 needs", "cloud #2 working"]);
    expect(store.getTickets().unread).toEqual([]);
    expect(store.getTickets().cards[2]!.sessions).toEqual(["cloud:org:w2:s2"]);
    // A schedule's runs are neither asked for nor shown.
    expect(m.loadRuns.mock.calls).toEqual([["local"]]);
  });

  it("has a cloud ticket started by hand, and tells one the server knows only once", async () => {
    const place = (workspaceId: string) => ({ orgId: "org", workspaceId, projectKey: "k", repository: null, readAt: NOW - 5_000 });
    m.pipelines.value = [
      { ...wirePipeline("own", "readyToMerge", "2026-11-12T18:35:00Z"), issue: issue(2), cloud: true, place: place("w2") },
      { ...wirePipeline("hand", "readyToMerge", "2026-11-12T18:35:00Z"), issue: issue(3), cloud: true, place: place("w3") },
      { ...wirePipeline("left", "readyToMerge", "2026-11-12T18:35:00Z"), issue: issue(4), cloud: true, place: { ...place("w4"), orgId: "left" } },
    ];
    show();
    await settle();
    expect(cards()).toEqual(["cloud #2 working", "cloud #3 needs"]);
    expect(store.getTickets().cards.map((card) => [card.others.length, card.asOf])).toEqual([[0, null], [0, NOW - 5_000]]);
  });

  it("keeps the finished ticket of a paused automation, and leaves out what tickets did not start", async () => {
    m.list.mockResolvedValue({ schedules: [automation("a", { state: "paused" }), automation("b", { githubTrigger: { event: "push" } })] });
    m.detail.mockResolvedValue({ runs: [merged(4)] });
    show();
    await settle();
    expect(cards()).toEqual(["cloud #4 done"]);
    expect(m.detail.mock.calls).toEqual([["a", "org"]]);
  });
});

describe("when the cloud is asked", () => {
  it("is not at all until somebody looks, and no more once nobody does", async () => {
    await wait(120_000);
    expect(m.list).not.toHaveBeenCalled();
    const { unmount } = show();
    await settle();
    expect(m.list).toHaveBeenCalledTimes(1);
    unmount();
    await wait(600_000);
    expect(m.list).toHaveBeenCalledTimes(1);
    expect(m.account.listeners.size + m.machines.listeners.size + m.automations.listeners.size + m.events.size).toBe(0);
  });

  it("asks every half minute while a ticket can change, and reads runs again only where something moved", async () => {
    m.detail.mockResolvedValue({ runs: [merged(2)] });
    show();
    await settle();
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(3);
    expect(m.detail).toHaveBeenCalledTimes(1);
    m.list.mockResolvedValue({ schedules: [automation("a", { tickets: { working: 1, asleep: 0, needsYou: 0, queued: 0 } })] });
    m.detail.mockResolvedValue({ runs: [cloudRun(8), merged(2)] });
    await wait(30_000);
    expect(cards()).toEqual(["cloud #8 working", "cloud #2 done"]);
    // At work, its phase can change without a word in the list.
    await wait(30_000);
    expect(m.detail).toHaveBeenCalledTimes(3);
  });

  it("asks for a mere glance every half minute only while a ticket is at work, and again as before once somebody looks", async () => {
    m.detail.mockResolvedValue({ runs: [merged(1)] });
    const glance = renderHook(() => store.useTicketsAtAGlance());
    await settle();
    expect(cards()).toEqual(["cloud #1 done"]);
    // The automation is on, and nothing is at work.
    await wait(4 * 60_000);
    expect(m.list).toHaveBeenCalledTimes(1);
    // Somebody opens the Overview: asked at once, and from then on as often as before.
    const overview = show();
    await settle();
    expect(m.list).toHaveBeenCalledTimes(2);
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(4);
    overview.unmount();
    await wait(4 * 60_000);
    expect(m.list).toHaveBeenCalledTimes(4);
    // A ticket has begun: seen with the next question, and followed closely until it ends.
    m.list.mockResolvedValue({ schedules: [automation("a", { tickets: { working: 1, asleep: 0, needsYou: 0, queued: 0 } })] });
    m.detail.mockResolvedValue({ runs: [cloudRun(2), merged(1)] });
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(5);
    expect(cards()).toEqual(["cloud #2 working", "cloud #1 done"]);
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(7);
    glance.unmount();
  });

  it.each([["waits for a person", { needsYou: 1 }, 1], ["sleeps", { asleep: 1 }, 1], ["waits its turn", { queued: 1 }, 9]])("asks for a mere glance at a ticket that %s: %j", async (_name, counts, asked) => {
    m.list.mockResolvedValue({ schedules: [automation("a", { tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0, ...counts } })] });
    renderHook(() => store.useTicketsAtAGlance());
    await settle();
    await wait(4 * 60_000);
    expect(m.list).toHaveBeenCalledTimes(asked);
  });

  it("does not ask a server that fails every half minute for a mere glance", async () => {
    m.list.mockRejectedValue(new Error("down"));
    renderHook(() => store.useTicketsAtAGlance());
    await settle();
    await wait(4 * 60_000);
    expect(m.list).toHaveBeenCalledTimes(1);
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(2);
  });

  it("asks an organization where nothing can change only every few minutes", async () => {
    m.list.mockResolvedValue({ schedules: [] });
    show();
    await settle();
    await wait(4 * 60_000);
    expect(m.list).toHaveBeenCalledTimes(1);
    await wait(60_000);
    expect(m.list).toHaveBeenCalledTimes(2);
  });

  it("does not ask while the window is hidden, and asks at once when it is seen again", async () => {
    show();
    await settle();
    hide(true);
    await wait(300_000);
    expect(m.list).toHaveBeenCalledTimes(1);
    hide(false);
    await settle();
    expect(m.list).toHaveBeenCalledTimes(2);
  });

  it("never asks in privacy mode, and drops what it had at once", async () => {
    show();
    await settle();
    expect(cards()).toHaveLength(1);
    act(() => m.privacy.set({ ready: true, enabled: true }));
    expect(store.getTickets()).toEqual({ cards: [], unread: [], inUse: false });
    await wait(120_000);
    expect(m.list).toHaveBeenCalledTimes(1);
  });

  it("drops them at sign-out, and an answer that comes after it", async () => {
    let answer!: (value: unknown) => void;
    show();
    await settle();
    m.detail.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await wait(30_000);
    act(() => m.account.set({ status: { state: "signed-out", identity: null } }));
    expect(cards()).toEqual([]);
    // Signed in again before the old answer: it still was not asked for by this sign-in.
    m.list.mockReturnValue(new Promise(() => undefined));
    act(() => m.account.set(signedIn("org") as never));
    await act(async () => answer({ runs: [cloudRun(7)] }));
    expect(cards()).toEqual([]);
    expect(unread()).toEqual(["cloud org asking"]);
  });

  it("forgets the tickets of the person before, also when they changed while nobody looked", async () => {
    show().unmount();
    show();
    await settle();
    cleanup();
    m.account.value = { status: { ...signedIn("org").status, context: { account: "b" }, identity: { email: "bob@example.com" } } } as never;
    m.list.mockReturnValue(new Promise(() => undefined));
    show();
    expect(cards()).toEqual([]);
  });
});

describe("a ticket that failed", () => {
  const failed = (number: number, endedAt: number) => cloudRun(number, { state: "failed", phase: "ended", category: "github-cli-missing", finishedAt: endedAt });

  it("asks for somebody until it is dismissed on this computer, also after a relaunch", async () => {
    localStorage.clear();
    m.detail.mockResolvedValue({ runs: [failed(3, NOW - 60_000)] });
    show();
    await settle();
    expect(cards()).toEqual(["cloud #3 needs"]);
    act(() => store.dismissTicket(store.getTickets().cards[0]!.id));
    expect(cards()).toEqual(["cloud #3 done"]);
    cleanup();
    vi.resetModules();
    store = await import("./tickets");
    show();
    await settle();
    expect(cards()).toEqual(["cloud #3 done"]);
  });

  it("does not bring up what failed before tickets were first shown here, but does the next day what failed since", async () => {
    localStorage.clear();
    // One whose end is not told goes by its beginning, and one with neither is shown.
    const untold = (number: number, startedAt: number | null) => ({ ...failed(number, 0), finishedAt: null, startedAt, scheduledFor: startedAt });
    m.detail.mockResolvedValue({ runs: [failed(3, NOW - 40 * 3_600_000), failed(5, NOW), untold(7, NOW - 60_000), untold(8, NOW - 40 * 3_600_000), untold(9, null)] });
    show();
    await settle();
    expect(cards().sort()).toEqual(["cloud #3 done", "cloud #5 needs", "cloud #7 needs", "cloud #8 done", "cloud #9 needs"]);
    cleanup();
    vi.setSystemTime(NOW + 48 * 3_600_000);
    vi.resetModules();
    store = await import("./tickets");
    show();
    await settle();
    expect(cards()).toContain("cloud #5 needs");
  });
});

describe("what cannot be asked", () => {
  it("keeps the tickets it had, with their time, and names the place", async () => {
    show();
    await settle();
    m.list.mockRejectedValue({ code: "cloud_workspace_unavailable", status: null });
    await wait(30_000);
    expect(cards()).toEqual(["cloud #2 working"]);
    expect(store.getTickets().cards[0]!.asOf).toBe(NOW);
    expect(store.getTickets().unread).toEqual([{ place: { kind: "cloud", id: "org" }, why: "failed", asOf: NOW, blank: false }]);
    m.list.mockResolvedValue({ schedules: [automation("a")] });
    await wait(30_000);
    expect([store.getTickets().cards[0]!.asOf, unread()]).toEqual([null, []]);
  });

  it("does so for one automation that fails beside one that answers", async () => {
    m.list.mockResolvedValue({ schedules: [automation("a"), automation("b")] });
    m.detail.mockImplementation(async (id: string) => {
      if (id === "b") throw { code: "cloud_workspace_unavailable", status: 503 };
      return { runs: [cloudRun(2)] };
    });
    show();
    await settle();
    expect([cards(), unread()]).toEqual([["cloud #2 working"], ["cloud org failed"]]);
    expect(store.getTickets().unread[0]!.asOf).toBeNull();
  });

  it("shows nothing of what the person may not see, not even what was read before, and calls it no error", async () => {
    show();
    await settle();
    m.detail.mockRejectedValue({ code: "cloud_workspace_not_found", status: 404 });
    await wait(30_000);
    expect([cards(), unread()]).toEqual([[], []]);
    m.list.mockRejectedValue({ code: "organization_admin_required", status: 403 });
    await wait(300_000);
    expect([cards(), unread()]).toEqual([[], []]);
  });

  it("says of a machine whether it is away, too old, failed or still asked, and since when its tickets are what they are", async () => {
    const client = (capability: boolean) => ({ client: { connection: { state: "connected" }, hasCapability: () => capability } });
    m.account.value = signedIn() as never;
    m.connections.value = { ...m.connections.value, machines: ["away", "plain", "old", "broken", "new"].map((machineId) => ({ machineId })), connections: { old: client(false), broken: client(true), new: client(true) } };
    const entry = (change: object) => ({ source: "cache", runsRead: true, error: null, syncedAt: NOW - 9_000, automations: [], runs: {}, pipelines: [], ...change });
    m.machines.value = { machines: { away: entry({ runs: { A: [localRun(6)] } }), plain: entry({}), broken: entry({ source: "live", error: "It did not answer." }) } };
    show();
    await settle();
    expect(unread()).toEqual(["machine away away", "machine old old", "machine broken failed", "machine new asking"]);
    expect(store.getTickets().cards.map((card) => card.asOf)).toEqual([NOW - 9_000]);
  });

  it("still shows after a relaunch what waits on a machine that is away, until it tells anew, is removed or refuses this computer", async () => {
    m.account.value = signedIn() as never;
    const client = { client: { connection: { state: "connected" }, hasCapability: () => true } };
    const waits = { ...wirePipeline("p6", "readyToMerge", "2026-11-12T18:35:00Z"), issue: issue(6), prompt: "Secret words" };
    const live = { source: "live", runsRead: true, error: null, syncedAt: NOW, automations: [wireAutomation("A")], runs: { A: [localRun(6, { status: "completed", awaitsPipeline: "p6", finalMessage: "Secret words" })] }, pipelines: [waits] };
    const relaunch = async (machine: unknown, connections: object) => {
      cleanup();
      vi.resetModules();
      store = await import("./tickets");
      m.machines.value = { machines: machine ? { srv: machine } : {} };
      m.connections.value = { ready: true, error: null, states: {}, machines: [{ machineId: "srv" }], connections: {}, ...connections };
      show();
      await settle();
    };
    await relaunch(live, { connections: { srv: client } });
    expect(cards()).toEqual(["machine #6 needs"]);
    // Only what a card shows is on disk.
    expect(JSON.stringify({ ...localStorage })).not.toContain("Secret words");

    const afterwards = { ...live, source: "cache", runsRead: false, runs: {}, pipelines: [{ id: "p6", state: "readyToMerge", modified: "2026-11-12T18:35:00Z" }] };
    vi.setSystemTime(NOW + 600_000);
    await relaunch(afterwards, {});
    expect(cards()).toEqual(["machine #6 needs"]);
    expect([store.getTickets().cards[0]!.asOf, store.getTickets().unread]).toEqual([NOW, [{ place: { kind: "machine", id: "srv" }, why: "away", asOf: NOW, blank: false }]]);

    // Connected, its list has come and its runs have not: that is not "no tickets".
    await relaunch({ ...afterwards, source: "live", pipelines: [] }, { connections: { srv: client } });
    expect(cards()).toEqual(["machine #6 needs"]);
    await relaunch({ ...live, runs: {}, pipelines: [] }, { connections: { srv: client } });
    expect(cards()).toEqual([]);
    await relaunch(afterwards, {});
    expect(cards()).toEqual([]);

    await relaunch(live, { connections: { srv: client } });
    await relaunch(afterwards, { states: { srv: { state: "accessRemoved" } } });
    expect(cards()).toEqual([]);
    await relaunch(live, { connections: { srv: client } });
    await relaunch(null, { machines: [] });
    await relaunch(afterwards, {});
    expect(cards()).toEqual([]);
  });

  it("says of a machine it knows nothing of that its tickets are not shown", async () => {
    m.account.value = signedIn() as never;
    m.connections.value = { ...m.connections.value, machines: [{ machineId: "srv" }] };
    m.machines.value = { machines: { srv: { source: "cache", runsRead: false, error: null, syncedAt: NOW, automations: [{ ...wireAutomation("A") }], runs: {}, pipelines: [] } } };
    show();
    await settle();
    expect(store.getTickets()).toMatchObject({ cards: [], inUse: true, unread: [{ why: "away", asOf: NOW, blank: true }] });
  });

  it("does not take half an answer for all of it: until a machine has told of its runs, nothing is kept and nothing is known", async () => {
    m.account.value = signedIn() as never;
    m.connections.value = { ...m.connections.value, machines: [{ machineId: "srv" }], connections: { srv: { client: { connection: { state: "connected" }, hasCapability: () => true } } } };
    const half = { source: "live", runsRead: false, error: null, syncedAt: NOW, automations: [wireAutomation("A")], runs: {}, pipelines: [] };
    m.machines.value = { machines: { srv: half } };
    show();
    await settle();
    expect(localStorage.getItem("terminalx.machineTickets.v1")).toBeNull();
    // The connection is lost before the rest came.
    act(() => { m.connections.value = { ...m.connections.value, connections: {} }; m.machines.set({ machines: { srv: { ...half, source: "cache" } } }); });
    expect(store.getTickets().unread).toEqual([{ place: { kind: "machine", id: "srv" }, why: "away", asOf: NOW, blank: true }]);
  });

  it("asks this computer again after a failure, and after its live connection was down", async () => {
    m.account.value = signedIn() as never;
    m.automations.value = { loaded: true, automations: [{ id: "local", issueTrigger: {} }], runs: {} };
    m.loadRuns.mockRejectedValueOnce(new Error("busy"));
    show();
    expect(unread()).toEqual(["here asking"]);
    await settle();
    expect(unread()).toEqual(["here failed"]);
    await wait(30_000);
    expect(unread()).toEqual([]);
    m.events.get("local_runtime_reattached")!();
    expect(m.loadRuns).toHaveBeenCalledTimes(3);
  });
});
