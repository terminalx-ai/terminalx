import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => vi.fn());
const updater = vi.hoisted(() => ({ check: vi.fn(), install: vi.fn() }));
const runtime = vi.hoisted(() => ({ work: vi.fn(), planUpdate: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: native }));
vi.mock("@/lib/nativeUpdater", () => ({ check: updater.check }));
vi.mock("@/lib/editors", () => ({ unsavedAnywhere: async () => null }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), localRuntime: runtime }));

const found = (version: string) => ({ version, downloadAndInstall: updater.install });
const channelOf = ([request]: [{ headers: { "X-Raccoon-Channel": string } }]) => request.headers["X-Raccoon-Channel"];

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  native.mockResolvedValue({ enabled: false, managed: false });
  updater.install.mockResolvedValue(undefined);
  runtime.work.mockResolvedValue({ epoch: "owner", work: [], readAt: 1 });
});

async function load() {
  await (await import("./dataPrivacy")).refreshDataPrivacy();
  const updates = await import("./updates");
  updates.switchUpdateChannel("beta");
  return updates;
}

it("lets go of a beta that was found when the channel becomes stable, and asks again", async () => {
  const updates = await load();
  updater.check.mockResolvedValueOnce(found("2.0.0-beta.1"));
  await updates.checkForUpdate();
  expect(updates.getUpdateState()).toMatchObject({ kind: "available", update: { version: "2.0.0-beta.1" } });

  updater.check.mockResolvedValueOnce(null);
  updates.switchUpdateChannel("stable");
  await updates.installUpdate();
  expect(updater.install).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(updates.getUpdateState()).toEqual({ kind: "none" }));
  expect(updater.check.mock.calls.map((call) => channelOf(call as never))).toEqual(["beta", "stable"]);
  await updates.retryUpdateInstall();
  expect(updater.install).not.toHaveBeenCalled();
});

it("does not take the answer about one channel for the other", async () => {
  const updates = await load();
  let answer!: (update: unknown) => void;
  updater.check.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const first = updates.checkForUpdate();
  updater.check.mockResolvedValueOnce(found("1.9.0"));
  updates.switchUpdateChannel("stable");
  answer(found("2.0.0-beta.1"));
  await first;
  await vi.waitFor(() => expect(updates.getUpdateState()).toMatchObject({ kind: "available", update: { version: "1.9.0" } }));
});

it("asks nothing by itself when nothing was known yet", async () => {
  const updates = await load();
  updates.switchUpdateChannel("stable");
  expect(updater.check).not.toHaveBeenCalled();
  expect(updates.getUpdateState().kind).toBe("idle");
});
