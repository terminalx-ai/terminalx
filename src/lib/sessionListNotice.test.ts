import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { dismissError, getErrorToasts } from "./errorToasts";
import { showSessionListNotice } from "./sessionListNotice";

afterEach(() => {
  vi.restoreAllMocks();
  for (const toast of getErrorToasts()) dismissError(toast.id);
});

it("says that the last good session list was put back, and where the damaged file is", async () => {
  vi.spyOn(api, "takeSessionListNotice").mockResolvedValue({ restored: true, setAside: "/data/index.json.corrupt.1.bak" });
  await showSessionListNotice();
  expect(getErrorToasts()).toEqual([expect.objectContaining({ title: "Your session list was restored", tone: "warning", cause: "The damaged file was kept: /data/index.json.corrupt.1.bak" })]);
});

it("says that the list starts empty when there was no good copy", async () => {
  vi.spyOn(api, "takeSessionListNotice").mockResolvedValue({ restored: false, setAside: "/data/index.json.corrupt.1.bak" });
  await showSessionListNotice();
  expect(getErrorToasts()).toEqual([expect.objectContaining({ title: "Your session list was damaged", action: expect.stringContaining("starts empty") })]);
});

it("says nothing when the list was never damaged or the command is not there", async () => {
  const take = vi.spyOn(api, "takeSessionListNotice").mockResolvedValue(null);
  await showSessionListNotice();
  take.mockRejectedValue(new Error("unknown command"));
  await showSessionListNotice();
  expect(getErrorToasts()).toEqual([]);
});
