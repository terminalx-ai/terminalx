// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/lib/transcript";
import { offlineSignal, processingImages, processingSignal, queuedSignal, rowSignal } from "./statusSignals";

const call = (name: string, input: Record<string, unknown>, done = false): ToolCall =>
  ({ id: `${name}-${JSON.stringify(input)}`, name, input, ...(done ? { result: { content: "" } } : {}) }) as unknown as ToolCall;

describe("status signals", () => {
  it("queued: names the held follow-ups, and is quiet with none", () => {
    expect(queuedSignal(0)).toBeNull();
    expect(queuedSignal(1)).toEqual({ state: "queued", label: "1 follow-up queued", short: "1 queued" });
    expect(queuedSignal(3)).toEqual({ state: "queued", label: "3 follow-ups queued", short: "3 queued" });
  });

  it("offline: a lost or unreachable machine, never a healthy or idle one", () => {
    expect(offlineSignal("reconnecting")).toEqual({ state: "offline", label: "Offline · reconnecting", short: "Offline" });
    expect(offlineSignal("offline")).toEqual({ state: "offline", label: "Offline", short: "Offline" });
    for (const state of ["idle", "connecting", "direct", "relay", undefined] as const) expect(offlineSignal(state)).toBeNull();
  });

  it("processing: counts image reads still running, not finished ones or other files", () => {
    const calls = [
      call("Read", { file_path: "/shots/a.png" }),
      call("Read", { file_path: "/shots/b.JPG" }),
      call("Read", { file_path: "/shots/c.png" }, true),
      call("Read", { file_path: "/src/app.ts" }),
      call("view_image", { path: "/shots/d.webp" }),
    ];
    expect(processingImages(calls)).toBe(3);
    expect(processingSignal(calls)).toEqual({ state: "processing", label: "Processing 3 images…", short: "3 images" });
    expect(processingSignal([calls[0]])).toEqual({ state: "processing", label: "Processing 1 image…", short: "1 image" });
    expect(processingSignal([calls[2], calls[3]])).toBeNull();
  });

  it("a row shows offline before queued, and queued only while the agent is not working", () => {
    expect(rowSignal({ connection: "reconnecting", queued: 2 })?.state).toBe("offline");
    expect(rowSignal({ queued: 2 })?.state).toBe("queued");
    expect(rowSignal({ queued: 2, working: true })).toBeNull();
    expect(rowSignal({})).toBeNull();
  });
});
