import { describe, expect, it } from "vitest";
import {
  baseLocalHarness,
  CLAUDE_CLOUD_HARNESS,
  cloudHarnessForLocal,
  CODEX_CLOUD_HARNESS,
  isVendorCloudHarness,
  localHarnessForCloud,
  runtimeSupportsVendorCloud,
  vendorCloudOptionDescription,
  vendorCloudSupportedOnPlatform,
} from "./vendorCloud";

describe("vendorCloud helpers", () => {
  it("maps local Claude and Codex harnesses to and from their vendor cloud counterparts", () => {
    expect(isVendorCloudHarness("claude-cloud")).toBe(true);
    expect(isVendorCloudHarness("codex-cloud")).toBe(true);
    expect(isVendorCloudHarness("CLAUDE-CLOUD")).toBe(true);
    expect(isVendorCloudHarness("claude")).toBe(false);
    expect(isVendorCloudHarness("codex")).toBe(false);
    expect(isVendorCloudHarness(null)).toBe(false);

    expect(localHarnessForCloud(CLAUDE_CLOUD_HARNESS)).toBe("claude");
    expect(localHarnessForCloud(CODEX_CLOUD_HARNESS)).toBe("codex");
    expect(localHarnessForCloud("claude")).toBeNull();

    expect(cloudHarnessForLocal("claude")).toBe(CLAUDE_CLOUD_HARNESS);
    expect(cloudHarnessForLocal("codex")).toBe(CODEX_CLOUD_HARNESS);
    expect(cloudHarnessForLocal("gemini")).toBeNull();

    expect(baseLocalHarness("claude-cloud")).toBe("claude");
    expect(baseLocalHarness("codex-cloud")).toBe("codex");
    expect(baseLocalHarness("antigravity")).toBe("antigravity");
  });

  it("offers vendor cloud execution only on macOS and Linux", () => {
    expect(vendorCloudSupportedOnPlatform("macos")).toBe(true);
    expect(vendorCloudSupportedOnPlatform("linux")).toBe(true);
    expect(vendorCloudSupportedOnPlatform("windows")).toBe(false);
    expect(vendorCloudSupportedOnPlatform(null)).toBe(false);
  });

  it("explains distinct file-change behavior for Claude Cloud and Codex Cloud", () => {
    expect(vendorCloudOptionDescription(CLAUDE_CLOUD_HARNESS)).toMatch(/push a branch/i);
    expect(vendorCloudOptionDescription(CODEX_CLOUD_HARNESS)).toMatch(/stay there/i);
  });

  it("checks remote runtime advertisement before offering vendor cloud on Cloud VMs and SSH hosts", () => {
    const unixRuntime = [
      { id: "claude", vendorCloud: true },
      { id: "codex", vendorCloud: true },
      { id: "antigravity", vendorCloud: true },
    ];
    expect(runtimeSupportsVendorCloud(unixRuntime, "claude")).toBe(true);
    expect(runtimeSupportsVendorCloud(unixRuntime, "claude-cloud")).toBe(true);
    expect(runtimeSupportsVendorCloud(unixRuntime, "codex")).toBe(true);
    expect(runtimeSupportsVendorCloud(unixRuntime, "codex-cloud")).toBe(true);
    expect(runtimeSupportsVendorCloud(unixRuntime, "antigravity")).toBe(false);

    // Older runtimes omit vendorCloud; Windows runtimes report false.
    const olderOrWindows = [
      { id: "claude" },
      { id: "codex", vendorCloud: false },
    ];
    expect(runtimeSupportsVendorCloud(olderOrWindows, "claude")).toBe(false);
    expect(runtimeSupportsVendorCloud(olderOrWindows, "codex")).toBe(false);
    expect(runtimeSupportsVendorCloud(null, "codex")).toBe(false);
  });
});
