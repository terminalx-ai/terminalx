// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const asked = vi.hoisted(() => vi.fn<(ids: string[]) => Promise<unknown[]>>());
vi.mock("@/lib/api", () => ({ api: { sessionSummaries: asked } }));

import { useSecondLine } from "@/components/layout/SecondLine";

const said = (sessionId: string) => ({ sessionId, tabId: "t", lastPrompt: null, lastReply: `Done with ${sessionId}`, waitingOn: null, updatedAt: "" });
let test = 0;
const entry = (id: string, modified = "2026-12-30T09:00:00Z") => ({ id: `${test}-${id}`, modified, tabs: [{ id: "t", status: "completed" }] }) as unknown as SessionEntry;

const observed = new Map<Element, IntersectionObserverCallback>();
class Observer {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(element: Element) { observed.set(element, this.callback); }
  disconnect() { for (const [element, callback] of observed) if (callback === this.callback) observed.delete(element); }
}

function Row({ session, unread = true, selected = false, icon = "none" }: { session: SessionEntry; unread?: boolean; selected?: boolean; icon?: string }) {
  const { line, ref } = useSecondLine({ session, on: true, selected, status: { id: "no_changes", icon }, unread, branch: null, pr: null, failing: false });
  return line && <span ref={ref} data-row={session.id} data-kind={line.kind}>{line.kind === "said" ? line.text : ""}</span>;
}

const show = (id: string, isIntersecting = true) => {
  const element = document.querySelector(`[data-row="${test}-${id}"]`)!;
  observed.get(element)!([{ target: element, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
};
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  test++;
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", Observer);
  asked.mockReset().mockImplementation(async (ids) => ids.map(said));
});
afterEach(() => {
  cleanup();
  observed.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("reads only the rows in view out of 300, in one call, and nothing more while they rest", async () => {
  const sessions = Array.from({ length: 300 }, (_, index) => entry(`s${index}`));
  render(<>{sessions.map((session) => <Row key={session.id} session={session} />)}</>);
  await pass(1_000);
  expect(asked).not.toHaveBeenCalled();
  act(() => { for (let index = 0; index < 20; index++) show(`s${index}`); });
  await pass(1_000);
  expect(asked).toHaveBeenCalledTimes(1);
  expect(asked.mock.calls[0][0]).toHaveLength(20);
  expect(document.querySelector(`[data-row="${test}-s0"]`)?.textContent).toBe(`“Done with ${test}-s0”`);
  // No timer: an hour at rest reads nothing.
  await pass(60 * 60_000);
  expect(asked).toHaveBeenCalledTimes(1);
});

it("asks for nothing for a row that is neither unread nor waiting", async () => {
  render(<Row session={entry("calm")} unread={false} />);
  await pass(10_000);
  expect(asked).not.toHaveBeenCalled();
});

it("reads a session that keeps moving at most every five seconds, without holding up another", async () => {
  const at = (second: number) => `2026-12-30T09:00:${String(second).padStart(2, "0")}Z`;
  const view = render(<><Row session={entry("a", at(0))} /><Row session={entry("b")} /></>);
  act(() => show("a"));
  await pass(300);
  expect(asked).toHaveBeenCalledTimes(1);
  for (let second = 1; second <= 4; second++) {
    view.rerender(<><Row session={entry("a", at(second))} /><Row session={entry("b")} /></>);
    await pass(500);
  }
  expect(asked).toHaveBeenCalledTimes(1);
  act(() => show("b"));
  await pass(300);
  expect(asked.mock.calls.map(([ids]) => ids)).toEqual([[`${test}-a`], [`${test}-b`]]);
  await pass(5_000);
  expect(asked).toHaveBeenCalledTimes(3);
});

it("holds the line's place while it is read, and keeps the words of a chat that was just opened", async () => {
  const session = entry("a");
  const view = render(<Row session={session} />);
  const line = () => document.querySelector<HTMLElement>(`[data-row="${test}-a"]`);
  expect(line()?.dataset.kind).toBe("reading");
  act(() => show("a"));
  await pass(300);
  expect(line()?.dataset.kind).toBe("said");
  // Opening it marks it read: the row must not shrink under the pointer.
  view.rerender(<Row session={session} unread={false} selected />);
  expect(line()?.dataset.kind).toBe("said");
  // The agent works again: what it said before is no longer the news.
  view.rerender(<Row session={session} unread={false} selected icon="working" />);
  expect(line()).toBeNull();
});

it("falls back instead of waiting for ever when the text cannot be read", async () => {
  asked.mockRejectedValue(new Error("gone"));
  render(<Row session={entry("a")} />);
  act(() => show("a"));
  await pass(300);
  expect(document.querySelector(`[data-row="${test}-a"]`)).toBeNull();
});
