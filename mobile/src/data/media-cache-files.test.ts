import { beforeEach, expect, it, vi } from "vitest";
import { mediaCacheExists } from "./media-stream";
const file = vi.hoisted(() => ({ exists: true, fails: false }));
vi.mock("expo-file-system", () => ({ File: class {
  get exists() { if (file.fails) throw new Error("Cache unavailable"); return file.exists; }
} }));
beforeEach(() => { file.exists = true; file.fails = false; });
it("checks whether a completed native file still exists", async () => {
  expect(await mediaCacheExists("file:///cache/clip.mp4")).toBe(true);
  file.exists = false;
  expect(await mediaCacheExists("file:///cache/clip.mp4")).toBe(false);
});
it("does not reuse a cache whose file status cannot be checked", async () => {
  file.fails = true;
  expect(await mediaCacheExists("file:///cache/clip.mp4")).toBe(false);
  expect(await mediaCacheExists("data:text/plain;base64,QQ==")).toBe(true);
});
