// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@codemirror/legacy-modes/mode/swift", () => {
  throw new Error("chunk failed to load");
});

import { loadLanguageFor } from "./codemirror";

afterEach(() => vi.restoreAllMocks());

it("says which file's highlighting failed to load instead of failing silently", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(loadLanguageFor("src/App.swift")).rejects.toThrow();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain("App.swift");
});
