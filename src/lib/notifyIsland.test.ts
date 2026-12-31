import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

const f = vi.hoisted(() => ({ speaks: false, invoke: vi.fn(async (command: string) => command === "show_native_notification") }));
vi.mock("@/lib/islandLive", () => ({ islandSpeaks: () => f.speaks, startIsland: () => {} }));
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
  it.each([[true, 0], [false, 1]])("with an island that speaks: %s, sends %i banners", async (speaks, sent) => {
    f.speaks = speaks;
    const { noteStatusChange } = await import("./notify");
    window.dispatchEvent(new Event("blur"));
    noteStatusChange(session, tab, "in_progress", "waiting");
    await vi.waitFor(() => expect(banners()).toHaveLength(sent));
  });
});
