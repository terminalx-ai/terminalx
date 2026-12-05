// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast, palettes, rgb, type RGB } from "./tokenContrast";

const AA = 4.5;

/** Brettel / Vienot linear-sRGB simulation matrices for colour-vision deficiency. */
function simulateCvd([r, g, b]: RGB, kind: "deuteranopia" | "protanopia" | "tritanopia"): RGB {
  const m =
    kind === "deuteranopia"
      ? [
          [0.625, 0.375, 0],
          [0.7, 0.3, 0],
          [0, 0.3, 0.7],
        ]
      : kind === "protanopia"
        ? [
            [0.567, 0.433, 0],
            [0.558, 0.442, 0],
            [0, 0.242, 0.758],
          ]
        : [
            [0.95, 0.05, 0],
            [0, 0.433, 0.567],
            [0, 0.475, 0.525],
          ];
  return [
    Math.min(1, Math.max(0, m[0][0] * r + m[0][1] * g + m[0][2] * b)),
    Math.min(1, Math.max(0, m[1][0] * r + m[1][1] * g + m[1][2] * b)),
    Math.min(1, Math.max(0, m[2][0] * r + m[2][1] * g + m[2][2] * b)),
  ];
}

function colorDistance(a: RGB, b: RGB): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function parseBlocks(css: string, pattern: RegExp) {
  return [...css.matchAll(pattern)].map((match) => ({
    selector: match[0].split("{")[0].trim(),
    groups: match.slice(1, -1),
    tokens: Object.fromEntries([...match[match.length - 1].matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])),
  }));
}

describe("PRO-172 accessibility CSS tokens, reduced motion and forced colours", () => {
  const css = readFileSync(new URL("./accessibility.css", import.meta.url), "utf8");
  const allPalettes = palettes();

  it("remaps add, destructive and warning tokens with WCAG AA contrast and distinct CVD separation", () => {
    const blocks = parseBlocks(css, /\[data-theme\]\[data-mode="(dark|light)"\]\[data-colour-vision="(red-green|blue-yellow)"\]\s*\{([^}]+)\}/g);
    expect(blocks).toHaveLength(4);

    for (const block of blocks) {
      const [mode, vision] = block.groups as ["dark" | "light", "red-green" | "blue-yellow"];
      const add = rgb(block.tokens["accent-add"]);
      const del = rgb(block.tokens.destructive);
      const delFg = rgb(block.tokens["destructive-foreground"]);
      const warn = rgb(block.tokens.warning);

      expect(contrast(delFg, del), `${vision} ${mode} destructive button`).toBeGreaterThanOrEqual(AA);

      // Added vs removed remain clearly separated under the targeted deficiency simulation.
      if (vision === "red-green") {
        expect(colorDistance(simulateCvd(add, "deuteranopia"), simulateCvd(del, "deuteranopia")), `${mode} deuteranopia`).toBeGreaterThan(0.35);
        expect(colorDistance(simulateCvd(add, "protanopia"), simulateCvd(del, "protanopia")), `${mode} protanopia`).toBeGreaterThan(0.35);
      } else {
        expect(colorDistance(simulateCvd(add, "tritanopia"), simulateCvd(del, "tritanopia")), `${mode} tritanopia`).toBeGreaterThan(0.35);
      }

      const modePalettes = allPalettes.filter((p) => (mode === "dark" ? p.dark : !p.dark));
      for (const palette of modePalettes) {
        const page = rgb(palette.tokens["surface-page"]);
        const card = rgb(palette.tokens["surface-card"]);
        for (const [label, colour] of [["add", add], ["destructive", del], ["warning", warn]] as const) {
          expect(contrast(colour, page), `${vision} ${mode} ${label} on ${palette.selector} page`).toBeGreaterThanOrEqual(AA);
          expect(contrast(colour, card), `${vision} ${mode} ${label} on ${palette.selector} card`).toBeGreaterThanOrEqual(AA);
        }
      }
    }
  });

  it("softens dark palettes in low-contrast mode while maintaining readable contrast", () => {
    const blocks = parseBlocks(css, /\[data-theme="(den|slate|moss|ember)"\]\[data-mode="dark"\]\[data-low-contrast="true"\][^{]*\{([^}]+)\}/g);
    expect(blocks).toHaveLength(4);
    for (const block of blocks) {
      const [theme] = block.groups;
      const base = allPalettes.find((p) => p.selector.includes(`data-theme="${theme}"`) && p.dark)!;
      const baseRatio = contrast(rgb(base.tokens["ink-strong"]), rgb(base.tokens["surface-page"]));
      const lowRatio = contrast(rgb(block.tokens["ink-strong"]), rgb(block.tokens["surface-page"]));
      expect(lowRatio, `${theme} low contrast is softer than default`).toBeLessThan(baseRatio);
      expect(lowRatio, `${theme} low contrast still exceeds AA`).toBeGreaterThanOrEqual(AA);
      expect(contrast(rgb(block.tokens["ink-muted"]), rgb(block.tokens["surface-page"])), `${theme} muted ink`).toBeGreaterThanOrEqual(AA);
    }
  });

  it("sharpens every palette, both Onyx modes included, in strong-contrast mode", () => {
    const blocks = parseBlocks(css, /\[data-theme="(den|slate|moss|ember)"\]\[data-mode="(dark|light)"\]\[data-contrast="strong"\][^{]*\{([^}]+)\}/g);
    // den, slate and moss in both modes; ember (dark only) in one block for both.
    expect(blocks.map((block) => block.groups.join(" "))).toEqual(["den dark", "den light", "slate dark", "slate light", "moss dark", "moss light", "ember dark"]);
    for (const block of blocks) {
      const [theme, mode] = block.groups;
      const base = allPalettes.find((p) => p.selector.includes(`data-theme="${theme}"`) && p.selector.includes(`data-mode="${mode}"`))!;
      for (const surface of ["surface-page", "surface-card", "surface-muted"]) {
        const ground = rgb(base.tokens[surface]);
        for (const ink of ["ink-strong", "ink-muted", "ink-faint"]) {
          const before = contrast(rgb(base.tokens[ink]), ground);
          const after = contrast(rgb(block.tokens[ink]), ground);
          const label = `${theme} ${mode} ${ink} on ${surface}`;
          if (ink === "ink-strong") expect(after, label).toBeGreaterThanOrEqual(before);
          else expect(after, label).toBeGreaterThan(before * 1.15);
          expect(after, label).toBeGreaterThanOrEqual(AA);
        }
      }
    }
    // Edges firm up in both modes.
    for (const mode of ["dark", "light"]) {
      const [ramp] = parseBlocks(css, new RegExp(`\\[data-mode="${mode}"\\]\\[data-contrast="strong"\\]\\s*\\{([^}]+)\\}`, "g"));
      expect(ramp, mode).toBeDefined();
      for (const token of ["hairline", "hairline-strong", "border", "card-edge"]) expect(ramp.tokens[token], `${mode} ${token}`).toBeDefined();
    }
  });

  it("includes global prefers-reduced-motion, menu scale-in and forced-colors rules", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation-duration: 0.01ms !important;");
    expect(css).toContain("transition-duration: 0.01ms !important;");
    expect(css).toContain("@keyframes menu-scale-in");
    expect(css).toContain("scale(0.96)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain("outline: 2px solid Highlight !important;");
  });
});
