import { describe, expect, it } from "vitest";
import {
  ALL_CATALOG_ITEMS,
  ALL_PLUGIN_COMMAND_NAMES,
  BUILD_WITH_GOOGLE_PLUGIN_NAMES,
  DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES,
  SCIENCE_PLUGIN_NAMES,
  findCatalogPluginForCommand,
  getPrimaryPluginCommand,
  resolvePluginDetail,
} from "./pluginCatalog";
import { resolveCommandModalDoc } from "./pluginCommandDocs";

describe("pluginCatalog active marketplace detail coverage", () => {
  it("exposes Google Workspace and Build with Google plugins with full overview docs, prompts, skills, links, and MCP specs", () => {
    expect(ALL_CATALOG_ITEMS.map((item) => item.name)).toEqual([
      "google-docs",
      "google-sheets",
      "google-slides",
      "google-drive",
      "google-calendar",
      "gmail",
      "gemini-api",
      "chrome-devtools",
      "android-cli",
      "firebase",
      "robotics",
      "google-antigravity-sdk",
      "google-developer-knowledge",
      "modern-web-guidance",
      "google-maps-platform",
      "dart-flutter",
      "data-agent-kit",
      "google-cloud-developer",
      "google-health-developer",
      "google-home-developer",
      "elephant-goldfish-model",
      "canva",
      "figma",
      "invideo",
      "kling-ai",
      "mobbin",
      "science-overview",
      "scientific-literature",
      "structural-biology",
      "genomics",
      "chemistry",
      "mass-spectrometry",
    ]);

    expect([...BUILD_WITH_GOOGLE_PLUGIN_NAMES]).toEqual([
      "gemini-api",
      "chrome-devtools",
      "android-cli",
      "firebase",
      "robotics",
      "google-antigravity-sdk",
      "google-developer-knowledge",
      "modern-web-guidance",
      "google-maps-platform",
      "dart-flutter",
      "data-agent-kit",
      "google-cloud-developer",
      "google-health-developer",
      "google-home-developer",
      "elephant-goldfish-model",
    ]);

    expect([...DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES]).toEqual([
      "canva",
      "figma",
      "invideo",
      "kling-ai",
      "mobbin",
    ]);

    expect([...SCIENCE_PLUGIN_NAMES]).toEqual([
      "science-overview",
      "scientific-literature",
      "structural-biology",
      "genomics",
      "chemistry",
      "mass-spectrometry",
    ]);

    for (const item of ALL_CATALOG_ITEMS) {
      const detail = resolvePluginDetail(item);
      expect(detail.slug, item.name).toBeTruthy();
      expect(detail.developer, item.name).toBeTruthy();
      expect(detail.version, item.name).toBeTruthy();
      expect(
        detail.commands.length + detail.mcpServers.length + detail.rules.length,
        item.name,
      ).toBeGreaterThanOrEqual(1);
      expect(detail.totalTokens, item.name).toBeGreaterThan(0);
      if (detail.commands.length > 0) {
        expect(detail.skillTokens, item.name).toBeGreaterThan(0);
      }

      if (detail.overviewDoc) {
        expect(detail.overviewDoc.heading, item.name).toBeTruthy();
        expect(detail.overviewDoc.lead, item.name).toBeTruthy();
      }

      if (item.mcp || item.capabilities.includes("MCP server") || item.capabilities.includes("Docs MCP") || item.auth?.providerId === "google") {
        expect(detail.mcpServers.length, `${item.name} mcpServers`).toBeGreaterThanOrEqual(1);
        for (const server of detail.mcpServers) {
          expect(server.url, `${item.name}/${server.name} url`).toBeTruthy();
          expect(server.domain, `${item.name}/${server.name} domain`).toBeTruthy();
          expect(server.tools.length, `${item.name}/${server.name} tools`).toBeGreaterThanOrEqual(1);
          expect(server.tokens, `${item.name}/${server.name} tokens`).toBeGreaterThan(0);
        }
        expect(detail.mcpTokens, `${item.name} mcpTokens`).toBeGreaterThan(0);
      }

      const primary = getPrimaryPluginCommand(item);
      expect(primary, `${item.name} primary command`).toBeTruthy();
      expect(ALL_PLUGIN_COMMAND_NAMES.has(primary.toLowerCase()), `${item.name} in ALL_PLUGIN_COMMAND_NAMES`).toBe(true);
      expect(findCatalogPluginForCommand(primary)?.name, `${item.name} reverse lookup`).toBe(item.name);

      for (const cmd of detail.commands) {
        const doc = resolveCommandModalDoc(item, detail, cmd);
        expect(doc.markdown.trim(), `${item.name}/${cmd.command} modal markdown`).toMatch(/^#\s+\S/m);
        expect(doc.markdown.length, `${item.name}/${cmd.command} modal markdown length`).toBeGreaterThan(80);
      }
    }
  });
});
