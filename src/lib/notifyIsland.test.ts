import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

const f = vi.hoisted(() => ({ takes: false, held: [] as (() => void)[], invoke: vi.fn(async (command: string, _args?: unknown) => command === "show_native_notification") }));
vi.mock("@/lib/islandLive", () => ({ islandTakes: (_s: string, _t: string, banner: () => void) => { if (f.takes) f.held.push(banner); return f.takes; }, startIsland: () => {} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: f.invoke }));

const tab = { id: "t", harness: "codex", status: "waiting" } as unknown as TabEntry;
const session = { id: "s", title: "Fix cart", projectPath: "/work/storefront", cwd: "/work/storefront", activeTab: "t", tabs: [tab] } as unknown as SessionEntry;
const banners = () => f.invoke.mock.calls.filter(([command]) => command === "show_native_notification");

beforeEach(() => {
  vi.resetModules();
  f.invoke.mockClear();
  localStorage.clear();
});

describe("a request that comes while another app is in front", () => {
  const waits = async () => {
    const { noteStatusChange } = await import("./notify");
    window.dispatchEvent(new Event("blur"));
    noteStatusChange(session, tab, "in_progress", "waiting");
  };

  it("sends the banner when the island does not take it", async () => {
    f.takes = false;
    await waits();
    await vi.waitFor(() => expect(banners()).toHaveLength(1));
  });

  it("leaves it to the island, which can have the banner sent after all, without a second tone", async () => {
    f.takes = true;
    await waits();
    expect(banners()).toHaveLength(0);
    f.held.splice(0).forEach((send) => send());
    await vi.waitFor(() => expect(banners()).toHaveLength(1));
    expect(banners()[0]).toMatchObject(["show_native_notification", { request: { silent: true, target: { sessionId: "s", tabId: "t" } } }]);
  });
});
