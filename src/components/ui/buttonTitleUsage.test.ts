// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * An icon-only button names itself with aria-label and shows its hint through the app tooltip (WithTooltip). A native
 * title attribute is a second, unstyled tooltip with its own delay, so it may not sit on an icon button.
 */

const SRC = join(__dirname, "..", "..");

/** Files that are not covered by this guard, with the reason. */
const ALLOWLIST = new Map<string, string>([]);

/** Native icon-only buttons are checked in these files. */
const NATIVE_BUTTON_FILES = new Set([
  "components/LocalRuntimeNotice.tsx",
  "components/files/FileTreeView.tsx",
  "components/orchestration/RunView.tsx",
  "components/changes/PrChecks.tsx",
  "components/computer/ComputerPanel.tsx",
  "components/cloud/CloudGit.tsx",
  "components/editor/EditorToolbar.tsx",
  "components/editor/DiffEditorPane.tsx",
  "components/chat/TurnBlock.tsx",
  "components/layout/StatusGroups.tsx",
  "components/layout/SidebarSort.tsx",
  "components/layout/LocalSidebarSections.tsx",
  "components/layout/ChatListSidebar.tsx",
  "components/layout/SessionSidebar.tsx",
  "components/layout/RunRows.tsx",
]);

/** Buttons whose label is text, not an icon: the title there is a longer hint. Keyed by file, then a fragment of the tag. */
const TEXT_BUTTONS = new Map<string, string[]>([
  ["components/changes/PrChecks.tsx", ["title={thread.path}"]],
  ["components/orchestration/RunView.tsx", ["Change this run's budget and window level", "The ${fromKind} come from the routing table"]],
  // A list heading: its visible name is the button's label.
  ["components/layout/SessionSidebar.tsx", ["id={`list-${id}`}"]],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.tsx$/.test(entry.name) || /\.test\.tsx$/.test(entry.name)) return [];
    return [path];
  });
}

/** The opening tag starting at `start`, read up to its closing angle bracket outside braces, quotes, and comments. */
function openingTag(source: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === "\\" && depth > 0) {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (depth > 0 && c === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) return source.slice(start);
      i = nl;
      continue;
    }
    if (depth > 0 && c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return source.slice(start);
      i = end + 1;
      continue;
    }
    if (c === '"' || (depth > 0 && (c === "'" || c === "`"))) quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return source.slice(start, i);
  }
  return source.slice(start);
}

function offenders(): string[] {
  const hits: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const name = relative(SRC, file).split(sep).join("/");
    if (ALLOWLIST.has(name)) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/<(Button|button)\b/g)) {
      const tag = openingTag(source, match.index!);
      if (!/\stitle=/.test(tag)) continue;
      const iconButton = match[1] === "Button" ? /size="icon/.test(tag) : NATIVE_BUTTON_FILES.has(name) && /aria-label=/.test(tag);
      if (!iconButton) continue;
      if (TEXT_BUTTONS.get(name)?.some((fragment) => tag.includes(fragment))) continue;
      hits.push(`${name}:${source.slice(0, match.index).split("\n").length}`);
    }
  }
  return hits;
}

describe("button title usage", () => {
  it("has no native title on an icon button; the app tooltip is used instead", () => {
    expect(offenders()).toEqual([]);
  });

  it("ignores apostrophes inside comments when scanning opening tags", () => {
    const snippet = `<Button size="icon-xs" onClick={() => {\n  // button's tooltip stays hidden\n  /* doesn't close tag */\n}}><span title="later" /></Button>`;
    expect(openingTag(snippet, 0)).not.toContain('title="later"');
  });

  it("still knows where the allowlisted files are", () => {
    const names = new Set(sourceFiles(SRC).map((file) => relative(SRC, file).split(sep).join("/")));
    for (const allowed of ALLOWLIST.keys()) expect(names.has(allowed), allowed).toBe(true);
  });
});
