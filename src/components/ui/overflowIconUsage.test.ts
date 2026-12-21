// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A button or menu entry that opens a menu of further actions shows the vertical ⋮ (EllipsisVertical) everywhere in
 * the app. The horizontal ⋯ (Ellipsis, MoreHorizontal, and its alias More) reads as text, so it may only appear where
 * it is not an overflow trigger.
 */

const SRC = join(__dirname, "..", "..");

/** Files that may still draw the horizontal glyph, each with the reason. */
const ALLOWLIST = new Map<string, string>([
  ["icons/drawn.tsx", "defines the icon set"],
  ["icons/index.ts", "exports the icon set"],
  // "Edit…": the dots extend the word, as a text ellipsis would; the button is labelled, not an icon-only overflow.
  ["components/settings/DefaultModelsSettings.tsx", "text ellipsis after a labelled button"],
  // Sidebar files that another change owns at the moment; their triggers move to ⋮ with that change.
  ["components/layout/SessionSidebar.tsx", "pending sidebar change"],
  ["components/layout/LocalSidebarSections.tsx", "pending sidebar change"],
]);

const HORIZONTAL = /<(Ellipsis|MoreHorizontal|More)(Icon)?\b(?!Vertical)/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.tsx$/.test(entry.name) || /\.test\.tsx$/.test(entry.name)) return [];
    return [path];
  });
}

describe("overflow menu icon", () => {
  it("uses the vertical ⋮ for every overflow trigger", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).split(sep).join("/");
      if (ALLOWLIST.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(HORIZONTAL)) {
        const line = text.slice(0, match.index).split("\n").length;
        offenders.push(`${rel}:${line} <${match[1]}>`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
