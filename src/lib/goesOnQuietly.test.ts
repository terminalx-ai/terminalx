import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import type { SessionEntry } from "@/types/session";
import { noLongerWaits, unlessItGoesOn } from "./goesOnQuietly";
import { patchTab, upsertSession } from "./sessions";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const session = { id: "s", projectPath: "/repo", cwd: "/repo", title: "Work", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
  tabs: [{ id: "t", harness: "claude", model: "", permissionMode: "default", status: "waiting", created: "", modified: "" }] } as SessionEntry;
let say: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  upsertSession(session);
  patchTab("s", "t", { status: "waiting", goesOnAt: undefined });
  say = vi.fn<() => void>();
  unlessItGoesOn("s", "t", say);
});
afterEach(() => { noLongerWaits("s", "t"); vi.useRealTimers(); });
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("a chat that waits", () => {
  it("calls for the person after a moment when nothing goes on by itself, or nobody can say", async () => {
    await after(2_900);
    expect(say).not.toHaveBeenCalled();
    await after(200);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it("says nothing while it goes on by itself, nor once it went on", async () => {
    await after(300);
    patchTab("s", "t", { goesOnAt: NOW + 60_000 });
    await after(60_000);
    expect(say).not.toHaveBeenCalled();
    patchTab("s", "t", { status: "in_progress", goesOnAt: undefined });
    noLongerWaits("s", "t");
    await after(120_000);
    expect(say).not.toHaveBeenCalled();
  });

  it("calls once when it gave up, or somebody pressed Don't continue", async () => {
    patchTab("s", "t", { goesOnAt: NOW + 60_000 });
    await after(5_000);
    patchTab("s", "t", { goesOnAt: undefined });
    await after(1_100);
    expect(say).toHaveBeenCalledTimes(1);
    await after(120_000);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it("does not take the person's own message for giving up", async () => {
    patchTab("s", "t", { goesOnAt: NOW + 60_000 });
    await after(5_000);
    patchTab("s", "t", { goesOnAt: undefined });
    await after(400);
    patchTab("s", "t", { status: "in_progress" });
    await after(120_000);
    expect(say).not.toHaveBeenCalled();
  });

  it("calls when its time has long passed and nothing happened, as when the runtime ended", async () => {
    patchTab("s", "t", { goesOnAt: NOW + 10_000 });
    await after(10_000 + GOES_ON_GRACE_MS - 100);
    expect(say).not.toHaveBeenCalled();
    // The store takes the mark off then, which reads as giving up: said a second later.
    await after(1_200);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it("goes on being quiet when the time is put off", async () => {
    patchTab("s", "t", { goesOnAt: NOW + 10_000 });
    await after(5_000);
    patchTab("s", "t", { goesOnAt: NOW + 300_000 });
    await after(200_000);
    expect(say).not.toHaveBeenCalled();
  });
});
