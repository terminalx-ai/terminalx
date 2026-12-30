import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotItem, BotItemList } from "@/types/botItems";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/api")>()), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, handler);
    return () => mocks.listeners.delete(name);
  }),
}));

const store = await import("@/lib/botItems");

const now = "2026-11-21T09:00:00Z";
const item = (number: number): BotItem => ({ number, title: `Item ${number}`, state: "planned", askedBy: "owner", addedBy: "b1", created: now, modified: now, spentUsd: 0 });
const list = (botId: string): BotItemList => ({ botId, revision: 1, items: [item(1)], unreadable: 0 });

/** The bots whose list cannot be read now. */
let broken: Set<string>;
const reads = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command).length;

beforeEach(async () => {
  store.resetBotItemsForTests();
  mocks.listeners.clear();
  broken = new Set();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation((command: string, args: { id: string; number: number }) => {
    if (command === "bots_needs_you") return Promise.resolve({ entries: [], counts: [] });
    if (command === "bot_items") return broken.has(args.id) ? Promise.reject(new Error("the file is locked")) : Promise.resolve(list(args.id));
    if (command === "bot_item") return Promise.resolve(item(args.number));
    return Promise.reject(new Error(`unexpected ${command}`));
  });
  await store.bootBotItems();
});
afterEach(cleanup);

describe("a bot's work list that could not be read", () => {
  it("says so for that bot only, never for another one", async () => {
    broken.add("b1");
    const first = renderHook(() => store.useBotItems("b1"));
    const second = renderHook(() => store.useBotItems("b2"));
    await waitFor(() => expect(first.result.current.error).toBe("the file is locked"));
    await waitFor(() => expect(second.result.current.list?.items).toHaveLength(1));
    expect(second.result.current.error).toBeNull();
  });

  it("is read again on Try again, and its error goes once it is read", async () => {
    broken.add("b1");
    const view = renderHook(() => store.useBotItems("b1"));
    await waitFor(() => expect(view.result.current.error).toBe("the file is locked"));
    broken.clear();
    await act(() => store.reloadBotItems("b1"));
    expect(view.result.current.list?.items).toHaveLength(1);
    expect(view.result.current.error).toBeNull();
  });

  it("is read again by itself when the bot's list changes, though it was never read", async () => {
    broken.add("b1");
    const view = renderHook(() => store.useBotItems("b1"));
    await waitFor(() => expect(view.result.current.error).not.toBeNull());
    broken.clear();
    act(() => mocks.listeners.get("bot_items_changed")!({ payload: { botId: "b1" } }));
    await waitFor(() => expect(view.result.current.list?.items).toHaveLength(1), { timeout: 2000 });
    expect(view.result.current.error).toBeNull();
  });
});

describe("a work item's page", () => {
  it("is read again on a change only while it is open", async () => {
    const page = renderHook(() => store.useBotItem("b1", 1));
    await waitFor(() => expect(page.result.current.loading).toBe(false));
    act(() => mocks.listeners.get("bots_changed")!({ payload: {} }));
    await waitFor(() => expect(reads("bot_item")).toBe(2), { timeout: 2000 });
    page.unmount();
    const needs = reads("bots_needs_you");
    act(() => mocks.listeners.get("bots_changed")!({ payload: {} }));
    await waitFor(() => expect(reads("bots_needs_you")).toBe(needs + 1), { timeout: 2000 });
    expect(reads("bot_item")).toBe(2);
  });
});
