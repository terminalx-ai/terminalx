import { describe, expect, it } from "vitest";
import { ALL_CATALOG_ITEMS, resolvePluginDetail } from "./pluginCatalog";

describe("pluginCatalog Google Workspace detail coverage", () => {
  it("exposes only Google Workspace plugins with full overview docs, prompts, skills, links, and MCP specs", () => {
    expect(ALL_CATALOG_ITEMS.map((item) => item.name)).toEqual([
      "google-docs",
      "google-sheets",
      "google-slides",
      "google-drive",
      "google-calendar",
      "gmail",
    ]);

    for (const item of ALL_CATALOG_ITEMS) {
      const detail = resolvePluginDetail(item);
      expect(detail.slug, item.name).toBeTruthy();
      expect(detail.developer, item.name).toBeTruthy();
      expect(detail.version, item.name).toBeTruthy();
      expect(detail.websiteUrl, item.name).toBeTruthy();
      expect(detail.prompts.length, item.name).toBeGreaterThanOrEqual(3);
      expect(detail.commands.length, item.name).toBeGreaterThanOrEqual(1);
      expect(detail.skillTokens, item.name).toBeGreaterThan(0);

      expect(detail.overviewDoc, item.name).not.toBeNull();
      expect(detail.overviewDoc?.heading, item.name).toBeTruthy();
      expect(detail.overviewDoc?.lead, item.name).toBeTruthy();
      expect(detail.overviewDoc?.skillsTable?.length, item.name).toBeGreaterThanOrEqual(1);

      if (item.mcp || item.capabilities.includes("MCP server") || item.auth?.providerId === "google") {
        expect(detail.mcpServers.length, `${item.name} mcpServers`).toBeGreaterThanOrEqual(1);
        for (const server of detail.mcpServers) {
          expect(server.url, `${item.name}/${server.name} url`).toBeTruthy();
          expect(server.domain, `${item.name}/${server.name} domain`).toBeTruthy();
          expect(server.tools.length, `${item.name}/${server.name} tools`).toBeGreaterThanOrEqual(1);
          expect(server.tokens, `${item.name}/${server.name} tokens`).toBeGreaterThan(0);
        }
        expect(detail.mcpTokens, `${item.name} mcpTokens`).toBeGreaterThan(0);
      }
    }
  });
});
