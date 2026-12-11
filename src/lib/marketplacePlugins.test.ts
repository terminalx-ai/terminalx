import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

describe("marketplacePlugins Rust persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    invokeMock.mockReset();
    vi.resetModules();
  });

  it("hydrates added/disabled plugins from Rust config and persists subsequent mutations", async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "marketplace_plugins_get") {
        return { added: ["google-docs", "gmail"], disabled: ["gmail"] };
      }
      if (cmd === "marketplace_plugins_set") {
        return args;
      }
      return undefined;
    });

    const mod = await import("./marketplacePlugins");
    await mod.hydrateMarketplacePlugins();

    expect(mod.getMarketplacePluginState()).toEqual({
      added: ["google-docs", "gmail"],
      disabled: ["gmail"],
    });

    mod.setMarketplacePluginDisabled("gmail", false);
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith("marketplace_plugins_set", {
      added: ["google-docs", "gmail"],
      disabled: [],
    });

    mod.removeMarketplacePlugin("google-docs");
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith("marketplace_plugins_set", {
      added: ["gmail"],
      disabled: [],
    });
  });

  it("migrates existing localStorage state into Rust config when Rust store is empty", async () => {
    window.localStorage.setItem(
      "terminalx.plugins.marketplaceState",
      JSON.stringify({ added: ["google-sheets"], disabled: [] }),
    );
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "marketplace_plugins_get") {
        return { added: [], disabled: [] };
      }
      return { added: ["google-sheets"], disabled: [] };
    });

    const mod = await import("./marketplacePlugins");
    await mod.hydrateMarketplacePlugins();
    await Promise.resolve();

    expect(invokeMock).toHaveBeenCalledWith("marketplace_plugins_set", {
      added: ["google-sheets"],
      disabled: [],
    });
  });

  it("exposes Build with Google slash commands when enabled and hides them when disabled", async () => {
    const mod = await import("./marketplacePlugins");
    const enabled = mod.getActivePluginSlashCommands({
      added: ["gemini-api", "google-maps-platform", "firebase"],
      disabled: ["firebase"],
    });
    expect(enabled.map((cmd) => cmd.name)).toEqual([
      "gemini-api-cli",
      "gemini-api-dev",
      "gemini-live-api-dev",
      "gemini-omni-flash-api",
      "genie-4-live-world",
      "google-maps-platform",
    ]);
  });

  it("exposes Design, Creative & Media slash commands when enabled and hides them when disabled", async () => {
    const mod = await import("./marketplacePlugins");
    const enabled = mod.getActivePluginSlashCommands({
      added: ["mobbin", "canva"],
      disabled: ["canva"],
    });
    expect(enabled.map((cmd) => cmd.name)).toEqual([
      "best-practices",
      "plain-writing",
      "redesign-screen",
      "search",
    ]);
  });
});
