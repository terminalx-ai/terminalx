import { expect, it, vi } from "vitest";
import type { DiscoveredSkill } from "@/types/skills";

vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
const { skillSourceLabel } = await import("./SkillPage");
const skill = (source: string, sourceLabel: string) => ({ source, sourceLabel }) as unknown as DiscoveredSkill;

it("names the plugin a skill comes from", () => {
  expect(skillSourceLabel(skill("plugin", "release-notes"))).toBe("The release-notes plugin");
  expect(skillSourceLabel(skill("plugin", " "))).toBe("A plugin");
  expect(skillSourceLabel(skill("personal", "~/.claude/skills"))).toBe("Yours");
});
