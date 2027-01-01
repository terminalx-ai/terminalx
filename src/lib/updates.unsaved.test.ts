import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A restart to update must not take unsaved files with it: a person is asked, and nobody at the computer means not now.
const updater = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn(), installed: vi.fn(), downloading: null as null | (() => void) }));
const editors = vi.hoisted(() => ({ unsaved: null as string | null }));
const confirm = vi.hoisted(() => ({ ask: vi.fn() }));
const runtime = vi.hoisted(() => ({ work: vi.fn(), planUpdate: vi.fn(), handOverInstalled: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: vi.fn(async () => ({ enabled: false, managed: false })) }));
vi.mock("@/lib/nativeUpdater", () => ({ check: updater.check }));
vi.mock("@/lib/editors", () => ({ unsavedAnywhere: async () => editors.unsaved }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: confirm.ask }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: updater.relaunch }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), localRuntime: runtime }));

const NOTES = "notes.txt has unsaved changes. They are lost unless you save first.";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  editors.unsaved = null;
  updater.downloading = null;
  confirm.ask.mockResolvedValue(false);
  updater.check.mockImplementation(async () => ({
    version: "9.9.9",
    downloadAndInstall: async (_progress: unknown, beforeInstall?: () => Promise<void>) => {
      updater.downloading?.();
      await beforeInstall?.();
      updater.installed();
    },
  }));
  runtime.work.mockResolvedValue({ epoch: "owner", work: [], readAt: 1 });
  runtime.planUpdate.mockResolvedValue(undefined);
  runtime.handOverInstalled.mockResolvedValue(true);
});
afterEach(() => vi.useRealTimers());

async function found() {
  await (await import("./dataPrivacy")).refreshDataPrivacy();
  const updates = await import("./updates");
  await updates.checkForUpdate();
  return updates;
}

it("asks before it restarts over unsaved files, and leaves the update there when the answer is not now", async () => {
  const updates = await found();
  editors.unsaved = NOTES;
  await updates.installUpdate();
  expect(confirm.ask).toHaveBeenCalledWith(expect.objectContaining({ body: NOTES, action: "Restart anyway", cancel: "Not now" }));
  expect(updater.installed).not.toHaveBeenCalled();
  expect(updates.getUpdateState().kind).toBe("available");

  confirm.ask.mockResolvedValue(true);
  await updates.installUpdate();
  // The same files are not asked about again once the download is there.
  expect(confirm.ask).toHaveBeenCalledTimes(2);
  expect(updater.relaunch).toHaveBeenCalledOnce();
});

it("asks when a file was changed during the download, and offers the update again after not now", async () => {
  const updates = await found();
  updater.downloading = () => { editors.unsaved = NOTES; };
  await updates.installUpdate();
  expect(confirm.ask).toHaveBeenCalledTimes(1);
  expect(updater.installed).not.toHaveBeenCalled();
  expect(updater.relaunch).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(updates.getUpdateState().kind).toBe("available"));
  expect(updates.getUpdateFailure()).toBeNull();
});

it("does not restart by itself while a file is unsaved, asks nobody, and does once it is saved", async () => {
  const updates = await found();
  vi.useFakeTimers();
  editors.unsaved = NOTES;
  (await import("./prefs")).setPrefs({ restartToUpdateWhenIdle: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(updater.installed).not.toHaveBeenCalled();
  expect(confirm.ask).not.toHaveBeenCalled();
  expect(updates.getUpdateState().kind).toBe("available");
  editors.unsaved = null;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(updater.relaunch).toHaveBeenCalledOnce();
});
