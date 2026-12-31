import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_PLUGIN_COMMAND_NAMES as CATALOG_COMMAND_NAMES, findCatalogPluginForCommand } from "./pluginCatalog";
import { ALL_PLUGIN_COMMAND_NAMES, findPluginCommandMeta } from "./pluginCommandMeta";

const ROOT = resolve(__dirname, "../..");

function readSource(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

function staticImportSpecifiers(source: string): string[] {
  // Match value imports (`import ... from "..."` excluding `import type ...`) and side-effect imports.
  const specs: string[] = [];
  for (const match of source.matchAll(/^\s*import\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm)) {
    specs.push(match[1]);
  }
  return specs;
}

describe("pluginCommandMeta stays in sync with pluginCatalog", () => {
  it("contains the exact same slash command names as pluginCatalog", () => {
    expect([...ALL_PLUGIN_COMMAND_NAMES].sort()).toEqual([...CATALOG_COMMAND_NAMES].sort());
  });

  it("resolves identical plugin name, icon, and tint for every catalog slash command", () => {
    for (const command of CATALOG_COMMAND_NAMES) {
      const full = findCatalogPluginForCommand(command);
      const light = findPluginCommandMeta(command);
      expect(full, `catalog lookup for ${command}`).not.toBeNull();
      expect(light, `lightweight lookup for ${command}`).toEqual({
        name: full!.name,
        icon: full!.icon,
        tint: full!.tint,
      });
    }
    expect(findPluginCommandMeta("")).toBeNull();
    expect(findPluginCommandMeta("/gdocs")).toEqual(findPluginCommandMeta("gdocs"));
  });
});

describe("cold-boot static import invariants", () => {
  it("keeps boot-path composer and plugin state modules off the heavy plugin catalog and enrichment data", () => {
    const bootFiles = [
      "src/lib/marketplacePluginsState.ts",
      "src/lib/pluginCommandMeta.ts",
      "src/components/chat/Composer.tsx",
      "src/components/chat/CommandChip.tsx",
      "src/components/chat/RichComposerEditor.tsx",
      "src/components/session/NewSessionView.tsx",
      "src/components/session/useNewSessionPicker.tsx",
    ];
    const forbidden = [
      "pluginCatalog",
      "pluginEnrichment",
      "remainingMarketplacePlugins",
      "pluginCommandDocsData",
    ];
    for (const file of bootFiles) {
      const imports = staticImportSpecifiers(readSource(file));
      for (const banned of forbidden) {
        expect(
          imports.some((spec) => spec.includes(banned)),
          `${file} must not statically import ${banned}`,
        ).toBe(false);
      }
    }
  });

  it("keeps settings registry, terminal view, markdown, codemirror, and swarm hive graph off cold-boot static imports", () => {
    const rules: readonly [file: string, forbidden: readonly string[]][] = [
      ["src/lib/settingsLinks.ts", ["settingsRegistry"]],
      ["src/lib/settingsDeepLink.ts", ["settingsRegistry"]],
      ["src/components/session/NewSessionView.tsx", ["./Composer\"", "/Composer\"", "RichComposerEditor"]],
      ["src/components/layout/SessionSidebar.tsx", ["ProjectSharedMemory", "IssuePipelineSettingsDialog", "OpenSshHostDialog", "ContinuationDialog"]],
      ["src/components/chat/SwarmBeeIcon.tsx", ["SwarmHiveGraph"]],
      ["src/components/dashboard/askInPlace.tsx", ["AskCards"]],
      ["src/components/layout/AgentUpdates.tsx", ["AgentSetup"]],
      ["src/components/session/AgentSetup.tsx", ["TerminalView"]],
      ["src/components/terminal/WorkspaceSetupNotice.tsx", ["WorkspaceSetupPane"]],
      ["src/components/cleanup/CleanupIndicator.tsx", ["CleanupRunView"]],
      ["src/App.tsx", ["streamdown", "SupportReportDialog", "SendFeedbackDialog", "IssueConfirmation"]],
      ["src/components/layout/AppShell.tsx", ["SupportReportDialog", "InviteWelcome", "BypassDialog", "SessionDialogs"]],
    ];
    for (const [file, forbidden] of rules) {
      const imports = staticImportSpecifiers(readSource(file));
      for (const banned of forbidden) {
        expect(
          imports.some((spec) => spec.includes(banned.replace(/"$/, "")) && (banned.endsWith("\"") ? spec.endsWith(banned.slice(0, -1)) : true)),
          `${file} must not statically import ${banned}`,
        ).toBe(false);
      }
    }
  });
});
