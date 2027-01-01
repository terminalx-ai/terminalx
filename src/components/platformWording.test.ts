// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// User-visible strings that named a Mac, the Keychain or ⌘ on every system. Each is now built from the
// platform words (`@/lib/platform`) or the keymap helpers (`@/lib/shortcuts`), so Windows and Linux see
// "this PC", "the Windows encrypted store", "Ctrl+D". This guards the literals from coming back.
const HARD_CODED: Record<string, string[]> = {
  "components/layout/StatusBar.tsx": ["Keeping this Mac awake"],
  "components/settings/SystemPowerSettings.tsx": ["Keep this Mac awake"],
  "components/settings/McpServerDialog.tsx": ["Stored in the Keychain", ">⌘↵<"],
  "components/settings/LinearManageDialog.tsx": ["OAuth (Keychain)", "Keychain tokens"],
  "components/skills/SkillsView.tsx": ["OS Keychain", "Saved in Keychain"],
  "components/session/WorkspacePanes.tsx": ["<Kbd>⌘D</Kbd>", "<Kbd>⇧⌘D</Kbd>", "(⌘D)"],
  "components/chat/SnippetPickerDialog.tsx": ["or ⌘;", "⌘E edit"],
  "components/chat/SnippetEditorDialog.tsx": ["press ⌘;"],
  "components/chat/LinkDirectoryDialog.tsx": [">⌘O<"],
  "components/layout/RightPanelNewTabHub.tsx": ["(⌘↵ to ask)"],
  "components/cloud/PortsPopover.tsx": [">⌘Y<", '"Meta+Y"'],
  "lib/machineConnections.ts": ["missing from Keychain"],
  "components/settings/AddBotAppsModal.tsx": ["OS Keychain"],
  "lib/mcpGateway.ts": ["OS Keychain"],
  "lib/pluginEnrichment.ts": ["OS Keychain", "local Keychain OAuth"],
};

describe("Mac-only wording", () => {
  for (const [file, literals] of Object.entries(HARD_CODED)) {
    it(`${file} says it in the words of the system it runs on`, () => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(literals.filter((literal) => source.includes(literal))).toEqual([]);
    });
  }
});
