import type { BotAccess, BotRoleTemplate } from "@/types/bots";
import { ACCESS_NAMES } from "./botLabels";

/** The role list's groups (23.03). A role this build does not place goes under Other. */
const GROUPS: { label: string; roles: string[] }[] = [
  { label: "Lead", roles: ["cto", "chief-of-staff"] },
  { label: "Build", roles: ["ux-designer", "qa-engineer", "release-manager", "docs-writer"] },
  { label: "Guard", roles: ["security-auditor", "watcher"] },
];

export function groupRoles(templates: BotRoleTemplate[]): { label: string; templates: BotRoleTemplate[] }[] {
  const placed = new Set(GROUPS.flatMap((group) => group.roles));
  const groups = GROUPS.map((group) => ({
    label: group.label,
    templates: group.roles
      .map((id) => templates.find((template) => template.id === id))
      .filter((template): template is BotRoleTemplate => !!template),
  }));
  groups.push({ label: "Other", templates: templates.filter((template) => !placed.has(template.id)) });
  return groups.filter((group) => group.templates.length > 0);
}

/** What a bot may do without asking, most first, in the words the New bot dialog and a bot's settings share. */
export const ACCESS_TIERS: { value: BotAccess; title: string; note: string }[] = [
  { value: "full", title: ACCESS_NAMES.full, note: "Edits, runs commands and opens pull requests without asking." },
  { value: "askOutward", title: ACCESS_NAMES.askOutward, note: "Asks before it pushes, comments or sends a message." },
  { value: "readReport", title: ACCESS_NAMES.readReport, note: "Reads code and writes reports. Changes nothing." },
];

const READ_REPORT_ROLES = new Set(["security-auditor", "watcher"]);

/** What a role usually may do. A runtime from before roles said so gives none: the two that only look stay readers. */
export function usualAccess(role: Pick<BotRoleTemplate, "id" | "recommendedAccess"> | null): BotAccess {
  if (!role) return "full";
  return role.recommendedAccess ?? (READ_REPORT_ROLES.has(role.id) ? "readReport" : "full");
}

const COMMON = new Set("a about all and any are as at be bot by do does each every for from get give go has have help her him his how in into is it its keep keeps let like make me my need new of on one or our out over please should some something tell that the their them then there these they this to up us want watch we what when which who will with work you your".split(" "));

/** The words that say something, cut to their stem: "reviews", "reviewing" and "review" count as one. */
function stems(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[a-z][a-z-]{2,}/g) ?? []).filter((word) => !COMMON.has(word)).map((word) => word.replace(/(ing|ies|es|ed|s|y)$/, "")).filter((word) => word.length > 2))];
}

/**
 * The role whose own words are closest to what the person typed, or null when none is clearly closer than the others:
 * no suggestion is better than a wrong one. A word in a role's title counts most, one in its description next.
 */
export function suggestRole(words: string, templates: readonly BotRoleTemplate[]): BotRoleTemplate | null {
  const asked = stems(words);
  if (asked.length === 0) return null;
  const scored = templates.map((template) => {
    const title = new Set(stems(template.title));
    const about = new Set(stems(template.description));
    const rest = new Set(stems([template.role, ...template.skills, ...template.duties.map((duty) => `${duty.title} ${duty.description}`)].join(" ")));
    const score = asked.reduce((sum, word) => sum + (title.has(word) ? 3 : about.has(word) ? 2 : rest.has(word) ? 0.5 : 0), 0);
    return { template, score };
  }).sort((a, b) => b.score - a.score);
  const [first, second] = scored;
  if (!first || first.score < 3 || (second && first.score - second.score < 1)) return null;
  return first.template;
}

/**
 * The standing instructions a new bot starts from, or undefined when the role's own text is right as it is. A role's
 * text is kept under the person's own words, so asking for something particular does not lose how the role works.
 */
export function startingRoleText({ name, words, role, project }: { name: string; words: string; role: BotRoleTemplate | null; project: { name: string; path: string } | null }): string | undefined {
  const own = words.trim() !== "" && words.trim() !== role?.description.trim() ? words.trim() : "";
  const linked = project ? `## Linked project\n\n- ${project.name} (\`${project.path}\`)\n` : "";
  if (role && !own && !linked) return undefined;
  const standing = role?.role.replace(/^\s*#\s[^\n]*\n+/, "").trim() ?? "";
  return [
    `# ${name}`,
    own && `## ${standing ? "What you were hired for" : "What you do"}\n\n${own}`,
    standing,
    linked.trim(),
  ].filter(Boolean).join("\n\n") + "\n";
}
