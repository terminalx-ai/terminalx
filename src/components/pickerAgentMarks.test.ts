// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every row that picks an agent or a provider's model shows that agent's
 * official logo in its own colour (P8a), never a grey glyph or a text chip.
 * These are the files that draw such rows or the triggers that open them.
 * Forms that render the shared picker (ReviewMenu, BotMenu, schedules, the
 * issue pipeline, RunView) get their marks from AgentModelMenu/AgentModelField.
 */
const SRC = join(__dirname, "..");
const PICKERS = [
  "components/models/AgentModelMenu.tsx",
  "components/models/AgentModelField.tsx",
  "components/chat/Composer.tsx",
  "components/dashboard/AgentDashboard.tsx",
  "components/layout/SidebarTree.tsx",
  "components/session/AgentMenu.tsx",
  "components/session/NewSessionView.tsx",
  "components/session/SessionAgentControls.tsx",
  "components/session/TabMenu.tsx",
  "components/session/TabStrip.tsx",
  "components/settings/DefaultModelsSettings.tsx",
];

describe("agent logos in pickers (P8a)", () => {
  it.each(PICKERS)("%s draws every agent mark in its brand colour", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    const marks = source.match(/<AgentMark\b[^>]*\/>/g) ?? [];
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.filter((mark) => !/\bbrand\b/.test(mark))).toEqual([]);
  });
});
