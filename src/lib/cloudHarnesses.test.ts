import { describe, expect, it } from "vitest";
import type { HarnessInfo } from "@/types/session";
import { cloudInstalledHarnesses } from "./cloudHarnesses";

const harness = (id: string, name: string, available = true): HarnessInfo => ({
  id,
  name,
  binary: id,
  available,
  installHint: "",
  installUrl: "",
  caps: {
    images: true,
    steer: true,
    permissionModes: true,
    effort: true,
    slashCommands: true,
    atMentions: true,
    fork: false,
    resume: true,
  },
});

describe("cloudInstalledHarnesses", () => {
  const local = [
    harness("claude", "Claude Code"),
    harness("codex", "Codex"),
    harness("antigravity", "Antigravity"),
    harness("cursor", "Cursor"),
    harness("opencode", "OpenCode"),
    harness("pi", "Pi"),
  ];

  it("shows only agents reported as installed by the connected cloud VM runtime", () => {
    const result = cloudInstalledHarnesses(local, [
      { id: "claude", name: "Claude Code" },
      { id: "antigravity", name: "Antigravity" },
    ]);
    expect(result.map((h) => h.id)).toEqual(["claude", "antigravity"]);
    expect(result.every((h) => h.available)).toBe(true);
  });

  it("includes a VM-installed agent even when absent from local harnesses", () => {
    const result = cloudInstalledHarnesses([harness("claude", "Claude Code")], [
      { id: "antigravity", name: "Antigravity" },
    ]);
    expect(result.map((h) => ({ id: h.id, name: h.name, available: h.available }))).toEqual([
      { id: "antigravity", name: "Antigravity", available: true },
    ]);
  });

  it("narrows to stock cloud VM agents when no live runtime is connected yet", () => {
    const result = cloudInstalledHarnesses(local, null);
    expect(result.map((h) => h.id)).toEqual(["claude", "codex", "antigravity"]);
  });
});
