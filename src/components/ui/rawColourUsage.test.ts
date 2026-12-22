// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The image viewer and the skills view draw with the theme's tokens, not raw palette colours, so Dark and Light
 * themes own every colour they show. The viewer's dark stage has its own tokens: the scrim it sits on and the ink on
 * it. Literal colours that stay on purpose (a connector's brand mark) are listed with the reason.
 */

const SRC = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(SRC, path), "utf8");
const RAW = /\b(?:bg|text|border|ring|outline|fill|stroke|from|to|via|divide|shadow)-(?:white|black|(?:neutral|gray|zinc|slate|stone)-\d{2,3})\b|\b(?:bg|text|border|ring|outline)-\[#[0-9a-fA-F]{3,8}\]/g;

/** A connector's brand mark keeps the brand's own colour, as the accent swatches do. */
const BRAND_MARK = /^\s*\{ name: "[\w-]+", icon: "\w+", tint: "text-\[#[0-9a-fA-F]{6}\]" \},$/;

function rawUses(path: string): string[] {
  return read(path).split("\n").flatMap((line, index) => (BRAND_MARK.test(line) ? [] : [...line.matchAll(RAW)].map((match) => `${path}:${index + 1} ${match[0]}`)));
}

describe("raw colours", () => {
  it("the image viewer uses the scrim tokens only", () => {
    expect(rawUses("components/ui/ImageViewer.tsx")).toEqual([]);
    expect(read("components/ui/ImageViewer.tsx")).toMatch(/text-on-scrim\b/);
  });

  it("the skills view uses the semantic tokens only", () => {
    expect(rawUses("components/skills/SkillsView.tsx")).toEqual([]);
  });

  it("defines the ink on the scrim in both Dark and Light", () => {
    const tokens = read("styles/tokens.css");
    for (const mode of ["dark", "light"]) {
      const block = tokens.slice(tokens.indexOf(`[data-mode="${mode}"] {`));
      const body = block.slice(0, block.indexOf("\n}"));
      for (const token of ["--on-scrim", "--on-scrim-muted", "--scrim-strong", "--scrim-surface"]) expect(body, `${mode} ${token}`).toMatch(new RegExp(`${token}:`));
    }
    const theme = read("styles/app.css");
    for (const color of ["--color-on-scrim:", "--color-on-scrim-muted:", "--color-scrim-surface:"]) expect(theme).toContain(color);
  });
});
