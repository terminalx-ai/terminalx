// @vitest-environment node
import { describe, expect, it } from "vitest";
import { contrast, rgb } from "@/styles/tokenContrast";
import { CODE_THEMES, codeThemeTokens, coerceCodeTheme, shikiThemesFor } from "./codeThemes";
import { codeMirrorThemeExtension } from "./codeThemesEditor";

const AA = 4.5;

describe("code theme registry (PRO-168)", () => {
  it("registers all 9 themes from screen 09.11", () => {
    expect(CODE_THEMES.map((t) => t.id)).toEqual([
      "den",
      "catppuccin-mocha",
      "dracula",
      "nord",
      "tokyo-night",
      "gruvbox-dark",
      "solarized-dark",
      "catppuccin-latte",
      "github-light",
    ]);
    expect(coerceCodeTheme("unknown")).toBe("den");
    expect(coerceCodeTheme("nord")).toBe("nord");
  });

  for (const theme of CODE_THEMES) {
    for (const mode of ["dark", "light"] as const) {
      it(`meets WCAG AA (${AA}:1) for plain text and comments in ${theme.id} (${mode})`, () => {
        const tokens = codeThemeTokens(theme.id, mode);
        const bg = rgb(tokens.background);
        const fg = rgb(tokens.foreground);
        const comment = rgb(tokens.comment);
        expect(contrast(fg, bg), `${theme.id} (${mode}) foreground on background`).toBeGreaterThanOrEqual(AA);
        expect(contrast(comment, bg), `${theme.id} (${mode}) comment on background`).toBeGreaterThanOrEqual(AA);
        expect(codeMirrorThemeExtension(theme.id, mode)).toBeTruthy();
        expect(shikiThemesFor(theme.id)).toHaveLength(2);
      });
    }
  }

  it("keeps a stable token map snapshot for every code theme", () => {
    const map = Object.fromEntries(
      CODE_THEMES.map((theme) => [theme.id, { group: theme.group, shiki: [theme.shikiLight, theme.shikiDark], tokens: theme.tokens }]),
    );
    expect(map).toMatchSnapshot();
  });
});
