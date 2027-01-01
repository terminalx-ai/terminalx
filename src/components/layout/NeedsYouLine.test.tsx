import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ things: [] as unknown[], store: { view: "project", selectedSessionId: null as string | null }, open: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => mocks.store }));
vi.mock("@/lib/deskState", () => ({ useDesk: () => ({ things: mocks.things }), useDeskThings: () => mocks.things }));
vi.mock("@/lib/deskOpen", () => ({ openThing: mocks.open, sessionOf: (thing: { session?: { id: string } }) => thing.session?.id ?? null }));

const { NeedsYouLine } = await import("./NeedsYouLine");
const chat = (id: string) => ({ id, source: "chat", session: { id } });
const line = () => screen.queryByTestId("needs-you-line");

beforeEach(() => { mocks.things = []; mocks.store = { view: "project", selectedSessionId: null }; mocks.open.mockReset(); });
afterEach(cleanup);

it("counts the things in Home's queue, chats and others alike, and opens the first", () => {
  mocks.things = [{ id: "run:r", source: "run" }, chat("a"), chat("b")];
  render(<NeedsYouLine />);
  expect(line()?.textContent).toContain("3 things need you");
  fireEvent.click(line()!);
  expect(mocks.open).toHaveBeenCalledWith(mocks.things[0]);
});

it("goes from the one that is open to the next, and round", () => {
  mocks.things = [chat("a"), chat("b")];
  mocks.store = { view: "welcome", selectedSessionId: "b" };
  render(<NeedsYouLine />);
  expect(line()?.textContent).toContain("Next");
  fireEvent.click(line()!);
  expect(mocks.open).toHaveBeenCalledWith(mocks.things[0]);
});

/** Presses the line, and lets the app do what opening that thing does to the selected session. */
const press = (rerender: (ui: React.ReactElement) => void) => {
  fireEvent.click(line()!);
  const opened = mocks.open.mock.lastCall![0] as { id: string; source: string; session?: { id: string } };
  if (opened.source !== "ticket") mocks.store = { view: opened.session ? "welcome" : "bots", selectedSessionId: opened.session?.id ?? null };
  rerender(<NeedsYouLine />);
  return opened.id;
};

it("goes past what opens no session: a bot's item, a ticket on the web, and a run beside its own chat", () => {
  mocks.things = [chat("a"), { id: "bot", source: "bot" }, { id: "ticket", source: "ticket" }, chat("b"), { id: "run:b", source: "run", session: { id: "b" } }];
  const { rerender } = render(<NeedsYouLine />);
  expect([1, 2, 3, 4, 5, 6].map(() => press(rerender))).toEqual(["a", "bot", "ticket", "b", "run:b", "a"]);
  // From a chat, a ticket leaves that chat selected.
  mocks.things = [chat("a"), { id: "ticket", source: "ticket" }, chat("b")];
  rerender(<NeedsYouLine />);
  expect([1, 2, 3].map(() => press(rerender))).toEqual(["ticket", "b", "a"]);
});

it("goes on from a session chosen by hand, and from the selected one when what it opened is settled", () => {
  mocks.things = [chat("a"), { id: "bot", source: "bot" }, chat("b"), chat("c")];
  const { rerender } = render(<NeedsYouLine />);
  press(rerender); press(rerender);
  mocks.store = { view: "welcome", selectedSessionId: "b" };
  rerender(<NeedsYouLine />);
  expect(press(rerender)).toBe("c");
  mocks.things = [chat("a"), chat("b")];
  mocks.store = { view: "welcome", selectedSessionId: "a" };
  rerender(<NeedsYouLine />);
  expect(press(rerender)).toBe("b");
});

it("begins again from a session chosen by hand, also from the one where the round began", () => {
  mocks.things = [chat("a"), { id: "ticket", source: "ticket" }, chat("b"), chat("c")];
  mocks.store = { view: "welcome", selectedSessionId: "a" };
  const { rerender } = render(<NeedsYouLine />);
  expect([press(rerender), press(rerender)]).toEqual(["ticket", "b"]);
  mocks.store = { view: "welcome", selectedSessionId: "a" };
  rerender(<NeedsYouLine />);
  expect(press(rerender)).toBe("ticket");
});

it("stays while the one thing that waits opened no session", () => {
  mocks.things = [{ id: "ticket", source: "ticket" }];
  const { rerender } = render(<NeedsYouLine />);
  press(rerender);
  expect(line()?.textContent).toContain("Open");
});

it("says nothing while nothing waits, or only the open one does", () => {
  render(<NeedsYouLine />);
  expect(line()).toBeNull();
  cleanup();
  mocks.things = [chat("a")];
  mocks.store = { view: "welcome", selectedSessionId: "a" };
  render(<NeedsYouLine />);
  expect(line()).toBeNull();
});

it("is not shown on Home, where the queue itself is", () => {
  mocks.things = [chat("a")];
  for (const view of ["home", "welcome"]) {
    mocks.store = { view, selectedSessionId: null };
    render(<NeedsYouLine />);
    expect(line()).toBeNull();
    cleanup();
  }
});
