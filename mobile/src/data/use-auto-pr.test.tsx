// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutoPrView, HostApi } from "./host-api";
import { useAutoPr } from "./use-auto-pr";

const view = (patch: Partial<AutoPrView> = {}): AutoPrView => ({ on: true, resolveConflicts: true, autoMerge: true, running: false, ...patch });
let root: Root, shown: ReturnType<typeof useAutoPr>, changed: () => void;
const api = { autoPr: vi.fn(), setAutoPr: vi.fn(), onSessionsChanged: vi.fn((listener: () => void) => { changed = listener; return () => { changed = () => {}; }; }) };
function Probe({ session = "s", connected = true, turn = "false" }) { shown = useAutoPr(api as unknown as HostApi, session, connected, turn); return null; }
const draw = (props: Parameters<typeof Probe>[0] = {}) => act(async () => root.render(<Probe {...props} />));

beforeEach(() => { vi.useFakeTimers(); api.autoPr.mockReset().mockResolvedValue(view()); api.setAutoPr.mockReset(); root = createRoot(document.createElement("div")); });
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });

it("keeps the last answer while the connection is gone, and never shows one session's for another", async () => {
  await draw();
  expect(shown.view).toEqual(view());
  await draw({ connected: false });
  expect(shown.view).toEqual(view());
  api.autoPr.mockReturnValue(new Promise(() => {}));
  await draw({ session: "other" });
  expect(shown.view).toBeNull();
});

it("follows a change made on the Mac, read once for many", async () => {
  await draw();
  api.autoPr.mockClear().mockResolvedValue(view({ on: false }));
  await act(async () => { for (let i = 0; i < 5; i++) changed(); await vi.advanceTimersByTimeAsync(500); });
  expect(api.autoPr).toHaveBeenCalledTimes(1);
  expect(shown.view?.on).toBe(false);
});

it("does not let an older read undo a change that is being saved", async () => {
  await draw();
  let saved!: (view: AutoPrView) => void;
  api.setAutoPr.mockReturnValue(new Promise((resolve) => { saved = resolve; }));
  await act(async () => { void shown.choose({ autoMerge: false }); });
  expect([shown.view?.autoMerge, shown.busy]).toEqual([false, true]);
  // The turn ends meanwhile, which would read it again.
  await draw({ turn: "true" });
  await act(async () => saved(view({ autoMerge: false })));
  expect([shown.view?.autoMerge, shown.busy]).toEqual([false, false]);
});

it("goes back to what the Mac has, and says why, when a change is refused", async () => {
  await draw();
  api.setAutoPr.mockRejectedValue(new Error("This run is in Trial."));
  await act(async () => { await shown.choose({ autoMerge: false }); });
  expect([shown.view?.autoMerge, shown.error, shown.busy]).toEqual([true, "This run is in Trial.", false]);
});
