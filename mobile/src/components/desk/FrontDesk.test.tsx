// @vitest-environment jsdom
import { deskWords } from "@terminalx/portable/desk";
import { act, useCallback, useEffect, useMemo, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetAnsweredForTests } from "@mobile/data/answered";
import { buildDesk, NO_EXTRAS, type DeskThing } from "@mobile/data/desk";
import type { HostApi, SessionSummary } from "@mobile/data/host-api";
import type { BotsOverview } from "@mobile/data/bots";
import { stage } from "@mobile/ui/testing/kit";
import { nextRows, SETTLED_FOR_MS, STILL_FOR_MS } from "./desk-rows";
import { FrontDesk } from "./FrontDesk";

const haptics = vi.hoisted(() => ({ impactAsync: vi.fn(async () => undefined), ImpactFeedbackStyle: { Light: "light" } }));
vi.mock("expo-haptics", () => haptics);
// A finger goes down before it presses: `press` in the kit is the press alone, as assistive technology does it.
vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  return {
    ...native,
    Pressable: ({ onPressIn, ...props }: any) => <div onMouseDown={onPressIn}><native.Pressable {...props} /></div>,
    Text: ({ maxFontSizeMultiplier, ...props }: any) => <span data-max-font-scale={maxFontSizeMultiplier !== undefined ? String(maxFontSizeMultiplier) : undefined}><native.Text {...props} /></span>,
  };
});
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());

const page = stage();
let clock = 1_000_000;
beforeEach(() => { resetAnsweredForTests(); vi.useFakeTimers(); vi.setSystemTime(clock); haptics.impactAsync.mockClear(); });
afterEach(() => { vi.useRealTimers(); clock += 1; });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const asking = (id: string, at: number): SessionSummary => ({
  id, title: `Session ${id}`, project: "storefront", worktree: id, modified: new Date(at).toISOString(),
  tabs: [{ id: `${id}-t`, harness: "claude", status: "waiting" }], rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
});
const permission = (id: string, requestId = `ask-${id}`) => ({ events: [{ id, sessionId: id, tabId: `${id}-t`, harness: "claude", seq: 1, ts: 1, payload: {
  type: "permission_requested", requestId, toolUseId: "t", toolName: "Bash", input: { command: `git push ${id}` }, options: [{ id: "yes", label: "Allow once", kind: "allow_once" }, { id: "no", label: "Deny", kind: "deny" }],
} }], hasMore: false });
const host = (over: Record<string, unknown> = {}) => ({
  tail: vi.fn(async (id: string) => permission(id)), canDrive: vi.fn(async () => true), features: vi.fn(async () => ({ questions: 1 })),
  respondPermission: vi.fn(async (): Promise<object> => ({ answered: true })), answerBot: vi.fn(async (): Promise<object> => ({ item: null, delivery: { sent: true } })), ...over,
});

const list: { set: (next: SessionSummary[]) => void } = { set: () => undefined };
function Desk({ api, sessions: first, connected = true, drives = true, bots = null, onOpen = () => undefined }: { api: ReturnType<typeof host>; sessions: SessionSummary[]; connected?: boolean; drives?: boolean; bots?: BotsOverview | null; onOpen?: (thing: DeskThing) => void }) {
  const [sessions, set] = useState(first);
  useEffect(() => { list.set = set; }, []);
  const desk = useMemo(() => buildDesk({ hosts: [{ id: "h", name: "Studio", state: connected ? "read" : "failed", sessions, extras: { ...NO_EXTRAS, bots, drives } }], now: clock }), [bots, connected, drives, sessions]);
  const placeOf = useCallback(() => ({ api: api as unknown as HostApi, hostId: "h", connected }), [api, connected]);
  const unread = connected ? [] : ["Studio"];
  return <FrontDesk desk={{ ...desk, loading: false, unread, off: [], others: false, placeOf, again: () => undefined, words: deskWords({ needs: desk.things.map((thing) => thing.kind), ready: desk.ready.length, loading: false, unread }) }}
    hereId="h" readyShown={4} onReadyShown={() => undefined} actionsFor={() => []} onLongPress={() => undefined} onOpen={onOpen} onOpenReady={() => undefined} onLookAgain={() => undefined} onAnswered={() => undefined} />;
}
const order = () => [...page.container.querySelectorAll('[data-testid^="waiting-row-"]')].map((row) => row.getAttribute("data-testid")!.slice("waiting-row-".length));
const finger = async (id: string) => { const target = page.byId(id)!; await act(async () => { target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }); };
const tap = async (id: string) => { await finger(id); await page.press(page.byId(id)); };

it("says how things stand, the longest wait first, and takes the answer once, with a tap felt", async () => {
  const api = host();
  await page.show(<Desk api={api} sessions={[asking("new", 9_000), asking("old", 1_000)]} />);
  await pass(STILL_FOR_MS);
  expect(page.byId("desk-title")!.textContent).toBe("Two answers and you are clear");
  expect(order()).toEqual(["old", "new"]);
  await tap("allow-old");
  expect(api.respondPermission).toHaveBeenCalledExactlyOnceWith("old", "old-t", "ask-old", "yes");
  expect(haptics.impactAsync).toHaveBeenCalledTimes(1);
  // The list has not changed yet: the row says what was sent and offers nothing more.
  expect(page.byId("settled-old")!.textContent).toBe("Sent: Allow once");
  expect(page.byId("allow-old")).toBeNull();
  expect(page.container.textContent).toContain("git push old");
  await pass(5_000);
  expect(page.byId("allow-old")).toBeNull();
  // Whatever it still waits for is then asked for where the whole conversation is, and never by the same request.
  await pass(15_000);
  expect(page.byId("allow-old")).toBeNull();
  expect(page.byId("open-old")!.textContent).toBe("Review");
});

it("keeps an answered row in its place until it was read, so that no other Allow slides under the thumb", async () => {
  const api = host();
  await page.show(<Desk api={api} sessions={[asking("a", 1_000), asking("b", 2_000)]} />);
  await pass(STILL_FOR_MS);
  await tap("allow-a");
  await act(async () => { list.set([asking("b", 2_000), asking("first", 0)]); });
  expect(order()).toEqual(["a", "b", "first"]);
  expect(page.byId("settled-a")!.textContent).toBe("Sent: Allow once");
  await pass(SETTLED_FOR_MS + 50);
  expect(order()).toEqual(["first", "b"]);
});

it("does not take a press that began just after the rows moved, and says to press again", async () => {
  const api = host();
  await page.show(<Desk api={api} sessions={[asking("a", 1_000), asking("b", 2_000)]} />);
  await pass(STILL_FOR_MS);
  // Settled on the computer: `b` comes to where `a` was.
  await act(async () => { list.set([asking("b", 2_000)]); });
  expect(page.byId("settled-a")!.textContent).toBe("No longer waiting");
  await pass(SETTLED_FOR_MS + 50);
  await tap("allow-b");
  expect(api.respondPermission).not.toHaveBeenCalled();
  expect(page.container.textContent).toContain("Press again");
  await pass(STILL_FOR_MS);
  await tap("allow-b");
  expect(api.respondPermission).toHaveBeenCalledTimes(1);
});

it("sends one answer for two presses, and offers the next request of the same agent as a new one", async () => {
  let arrive!: (value: object) => void;
  let request = "one";
  const api = host({ tail: vi.fn(async (id: string) => permission(id, request)), respondPermission: vi.fn(() => new Promise<object>((done) => { arrive = done; })) });
  await page.show(<Desk api={api} sessions={[asking("a", 1_000)]} />);
  await pass(STILL_FOR_MS);
  const allow = page.byId("allow-a")!;
  await act(async () => { allow.click(); allow.click(); });
  expect(api.respondPermission).toHaveBeenCalledTimes(1);
  request = "two";
  await act(async () => { arrive({ answered: true }); });
  await pass(0);
  expect(page.byId("settled-a")).toBeNull();
  await tap("allow-a");
  expect(api.respondPermission).toHaveBeenCalledTimes(1);
  await pass(STILL_FOR_MS);
  await tap("allow-a");
  expect(api.respondPermission).toHaveBeenLastCalledWith("a", "a-t", "two", "yes");
});

it("says that an answer did not arrive and keeps the question, with nothing felt", async () => {
  await page.show(<Desk api={host({ respondPermission: vi.fn(async () => ({ answered: false, message: "It was already answered." })) })} sessions={[asking("a", 1_000)]} />);
  await pass(STILL_FOR_MS);
  await tap("deny-a");
  expect(page.container.querySelector('[role="alert"]')!.textContent).toContain("It was already answered.");
  expect(page.byId("deny-a")).not.toBeNull();
  expect(haptics.impactAsync).not.toHaveBeenCalled();
});

it("offers no answer for a computer that is away, and does not say that nothing needs the person", async () => {
  const api = host();
  await page.show(<Desk api={api} connected={false} sessions={[asking("a", 1_000)]} />);
  await pass(STILL_FOR_MS);
  expect(page.byId("allow-a")).toBeNull();
  expect(page.container.textContent).toContain("Not connected · Session a");
  expect(page.byId("desk-note")!.textContent).toBe("Could not look at Studio, so more may wait there.");
  expect(api.tail).not.toHaveBeenCalled();
  await act(async () => { list.set([]); });
  expect(page.byId("desk-title")!.textContent).toBe("Nothing needs you, as far as can be seen");
});

it("says the finished work as well as what could not be read, neither in place of the other", async () => {
  const finished: SessionSummary = { ...asking("done", 1_000), modified: new Date(clock).toISOString(), tabs: [{ id: "done-t", harness: "claude", status: "completed" }], rowStatus: undefined };
  await page.show(<Desk api={host()} connected={false} sessions={[asking("a", 1_000), finished]} />);
  expect(page.byId("desk-note")!.textContent).toBe("Could not look at Studio, so more may wait there.");
  expect(page.byId("desk-finished")!.textContent).toBe("One finished piece of work to look at.");
});

it("answers a bot's question by the answer's place in the bot's own list, and opens one that starts something", async () => {
  const item = (number: number, question: object) => ({ kind: "item", botId: "ada", at: new Date(1_000).toISOString(), item: { number, title: `Item ${number}`, state: "needsYou", question: { id: `q${number}`, asked: "", text: `Question ${number}?`, answers: ["Yes", "No"], ...question } } });
  const bots = { bots: { revision: 1, bots: [{ id: "ada", name: "Ada", roleTitle: "Billing" }], unreadable: 0 }, needsYou: { counts: [], entries: [item(1, {}), item(2, { purpose: "startRun", run: "r" })] }, team: [] } as unknown as BotsOverview;
  const api = host();
  const onOpen = vi.fn();
  await page.show(<Desk api={api} sessions={[]} bots={bots} onOpen={onOpen} />);
  await pass(STILL_FOR_MS);
  await tap("answer-bot:ada#1:q1-1");
  expect(api.answerBot).toHaveBeenCalledExactlyOnceWith("ada", 1, { answer: 1 }, "q1");
  expect(page.byId("settled-bot:ada#1:q1")!.textContent).toBe("Sent: No");
  expect(page.byId("answer-bot:ada#2:q2-0")).toBeNull();
  await page.press(page.byId("open-bot:ada#2:q2"));
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("sends a bot's answer once for two taps that land before the page is drawn again", async () => {
  const bots = { bots: { revision: 1, bots: [{ id: "ada", name: "Ada", roleTitle: "Billing" }], unreadable: 0 }, needsYou: { counts: [], entries: [{ kind: "item", botId: "ada", at: null, item: { number: 1, title: "Refunds", state: "needsYou", question: { id: "q", asked: "", text: "Refund?", answers: ["Yes", "No"] } } }] }, team: [] } as unknown as BotsOverview;
  const api = host();
  await page.show(<Desk api={api} sessions={[]} bots={bots} />);
  await pass(STILL_FOR_MS);
  const [yes, no] = [page.byId("answer-bot:ada#1:q-0")!, page.byId("answer-bot:ada#1:q-1")!];
  await act(async () => { yes.click(); no.click(); });
  expect(api.answerBot).toHaveBeenCalledTimes(1);
});

it("shows a bot's question, and offers no answer to it, on a phone that may only look", async () => {
  const bots = { bots: { revision: 1, bots: [{ id: "ada", name: "Ada", roleTitle: "Billing" }], unreadable: 0 }, needsYou: { counts: [], entries: [{ kind: "item", botId: "ada", at: null, item: { number: 1, title: "Refunds", state: "needsYou", question: { id: "q", asked: "", text: "Refund it?", answers: ["Yes", "No"] } } }] }, team: [] } as unknown as BotsOverview;
  await page.show(<Desk api={host()} sessions={[]} bots={bots} drives={false} />);
  expect(page.container.textContent).toContain("Refund it?");
  expect(page.byId("answer-bot:ada#1:q-0")).toBeNull();
  expect(page.byId("open-bot:ada#1:q")).not.toBeNull();
});

it("says whose chat it is, where bots have chats of the same name", async () => {
  const chat = (name: string, session: SessionSummary): SessionSummary => ({ ...session, title: "Home chat", project: "Quick chats", kind: "quick", bot: { id: name, name, roleTemplateId: "cto", chat: true } });
  const done = (id: string): SessionSummary => ({ ...asking(id, 1_000), tabs: [{ id: `${id}-t`, harness: "claude", status: "completed" }], rowStatus: { tabs: [{ status: "completed" }] } });
  await page.show(<Desk api={host()} sessions={[chat("Kestrel", asking("a", clock)), chat("Heron", { ...done("b"), modified: new Date(clock).toISOString() }), { ...done("c"), modified: new Date(clock).toISOString() }]} />);
  await pass(STILL_FOR_MS);
  const row = (id: string) => page.byId(`session-row-${id}`)!;
  // In front of the title, which is cut at the end of its line.
  expect(row("a").textContent).toContain("Kestrel · Home chat");
  expect(row("a").getAttribute("aria-label")).toMatch(/^Kestrel · Home chat, /);
  expect(row("b").textContent).toContain("Heron · Quick chats");
  expect(row("b").getAttribute("aria-label")).toMatch(/^Home chat, Heron · Quick chats, /);
  expect(row("c").getAttribute("aria-label")).toMatch(/^Session c, storefront · c, /);
});

it("reads only the chats on the page, and the rest when they are shown", async () => {
  const api = host();
  await page.show(<Desk api={api} sessions={Array.from({ length: 20 }, (_, index) => asking(`s${index}`, index * 1_000))} />);
  await pass(STILL_FOR_MS);
  expect(order()).toHaveLength(6);
  expect(api.tail).toHaveBeenCalledTimes(6);
  await page.press(page.byId("desk-more"));
  await pass(0);
  expect(order()).toHaveLength(16);
  expect(api.tail).toHaveBeenCalledTimes(16);
});

it("gives back the same rows while nothing changed", () => {
  const { things } = buildDesk({ hosts: [{ id: "h", name: "Studio", state: "read", sessions: [asking("a", 1)], extras: NO_EXTRAS }], now: 1 });
  const rows = nextRows([], things, 1);
  expect(nextRows(rows, things, 2)).toBe(rows);
});

it("offers to look at all machines beside the word that one was not looked at, and not before this one has answered", async () => {
  const none = buildDesk({ hosts: [], now: clock });
  const look = vi.fn();
  const show = (loading: boolean) => page.show(<FrontDesk desk={{ ...none, loading, unread: [], off: [], others: true, placeOf: () => null, again: () => undefined, words: deskWords({ needs: [], ready: 0, loading, unread: [], unasked: ["build-01"] }) }}
    hereId="h" readyShown={4} onReadyShown={() => undefined} actionsFor={() => []} onLongPress={() => undefined} onOpen={() => undefined} onOpenReady={() => undefined} onLookAgain={() => undefined} onLookAtAll={look} onAnswered={() => undefined} />);
  await show(true);
  expect(page.byId("desk-look-at-all")).toBeNull();
  await show(false);
  expect(page.byId("desk-note")!.textContent).toBe("build-01 was not looked at, so what waits there is not known.");
  await page.press(page.byId("desk-look-at-all"));
  expect(look).toHaveBeenCalledTimes(1);
});

it("caps Dynamic Type scaling on desk-note and desk-finished subtitles so the header does not crowd out the list", async () => {
  const finished: SessionSummary = { ...asking("done", 1_000), modified: new Date(clock).toISOString(), tabs: [{ id: "done-t", harness: "claude", status: "completed" }], rowStatus: undefined };
  await page.show(<Desk api={host()} connected={false} sessions={[asking("a", 1_000), finished]} />);
  const noteScale = Number(page.byId("desk-note")!.parentElement?.getAttribute("data-max-font-scale"));
  const finishedScale = Number(page.byId("desk-finished")!.parentElement?.getAttribute("data-max-font-scale"));
  expect(noteScale).toBeGreaterThanOrEqual(1);
  expect(noteScale).toBeLessThanOrEqual(2);
  expect(finishedScale).toBe(noteScale);
});

it("keeps colliding session ids from two hosts separate and routes each answer to the right host api", async () => {
  const apiA = host({ tail: vi.fn(async () => permission("s1", "ask-a")) });
  const apiB = host({ tail: vi.fn(async () => permission("s1", "ask-b")) });
  const desk = buildDesk({
    hosts: [
      { id: "mac-a", name: "Studio A", state: "read", sessions: [asking("s1", 1_000)], extras: { ...NO_EXTRAS, drives: true } },
      { id: "mac-b", name: "Studio B", state: "read", sessions: [asking("s1", 2_000)], extras: { ...NO_EXTRAS, drives: true } },
    ],
    now: clock,
  });
  const placeOf = (hostId: string) =>
    hostId === "mac-a"
      ? { api: apiA as unknown as HostApi, hostId: "mac-a", connected: true }
      : hostId === "mac-b"
        ? { api: apiB as unknown as HostApi, hostId: "mac-b", connected: true }
        : null;
  await page.show(
    <FrontDesk
      desk={{ ...desk, loading: false, unread: [], off: [], others: false, placeOf, again: () => undefined, words: deskWords({ needs: desk.things.map((thing) => thing.kind), ready: 0, loading: false, unread: [] }) }}
      hereId={null} readyShown={4} onReadyShown={() => undefined} actionsFor={() => []} onLongPress={() => undefined}
      onOpen={() => undefined} onOpenReady={() => undefined} onLookAgain={() => undefined} onAnswered={() => undefined}
    />,
  );
  await pass(STILL_FOR_MS);
  expect(order()).toEqual(["host:mac-a:session:s1", "host:mac-b:session:s1"]);
  expect(apiA.tail).toHaveBeenCalledWith("s1", "s1-t");
  expect(apiB.tail).toHaveBeenCalledWith("s1", "s1-t");

  await tap("allow-host:mac-b:session:s1");
  expect(apiB.respondPermission).toHaveBeenCalledExactlyOnceWith("s1", "s1-t", "ask-b", "yes");
  expect(apiA.respondPermission).not.toHaveBeenCalled();

  await pass(STILL_FOR_MS);
  await tap("allow-host:mac-a:session:s1");
  expect(apiA.respondPermission).toHaveBeenCalledExactlyOnceWith("s1", "s1-t", "ask-a", "yes");
});
