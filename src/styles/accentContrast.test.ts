// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast, palettes, rgb } from "./tokenContrast";
import { ACCENTS } from "@/lib/theme";

const AA = 4.5;

function accentOverrides(): Array<{ mode: "dark" | "light"; accent: string; tokens: Record<string, string> }> {
  const css = readFileSync(new URL("./accents.css", import.meta.url), "utf8");
  return [...css.matchAll(/\[data-theme\]\[data-mode="(dark|light)"\]\[data-accent="([\w-]+)"\]\s*\{([^}]+)\}/g)].map(([, mode, accent, body]) => ({
    mode: mode as "dark" | "light",
    accent,
    tokens: Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])),
  }));
}

describe("accent colour contrast (PRO-301)", () => {
  const overrides = accentOverrides();
  const allPalettes = palettes();

  it("defines dark and light overrides for every registered accent", () => {
    for (const accent of ACCENTS) {
      expect(overrides.some((entry) => entry.accent === accent.id && entry.mode === "dark"), `${accent.id} dark`).toBe(true);
      expect(overrides.some((entry) => entry.accent === accent.id && entry.mode === "light"), `${accent.id} light`).toBe(true);
    }
  });

  for (const entry of overrides) {
    it(`meets WCAG AA (${AA}:1) for ${entry.accent} in ${entry.mode} mode across every theme surface`, () => {
      const accentRgb = rgb(entry.tokens.accent);
      const fgRgb = rgb(entry.tokens["accent-fg"]);
      expect(contrast(fgRgb, accentRgb), `${entry.accent} accent-fg on accent`).toBeGreaterThanOrEqual(AA);
      expect(entry.tokens.ring).toBe(entry.tokens.accent);

      const matchingPalettes = allPalettes.filter((p) => (entry.mode === "dark" ? p.dark : !p.dark));
      expect(matchingPalettes.length).toBeGreaterThan(0);
      for (const palette of matchingPalettes) {
        for (const surface of ["page", "card", "raised", "muted", "selected"]) {
          const ground = rgb(palette.tokens[`surface-${surface}`]);
          expect(contrast(accentRgb, ground), `${entry.accent} on ${palette.selector} surface-${surface}`).toBeGreaterThanOrEqual(AA);
        }
      }
    });
  }
});
