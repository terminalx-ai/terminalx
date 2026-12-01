import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_ZOOM_PERCENT_OPTIONS,
  clampAppZoom,
  getAppZoom,
  resetAppZoom,
  setAppZoom,
  stepAppZoom,
  unscaledTitlebarInset,
} from "./appZoom";
import {
  GEIST_MONO_STACK,
  IA_WRITER_MONO_STACK,
  NERD_FONT_FAMILY,
  applyTypographyVars,
  clampTerminalFontSize,
  missingFontMessage,
  resolveCodeFont,
  resolveTerminalFont,
  setFontAvailabilityProbeForTests,
} from "./fonts";

afterEach(() => {
  setFontAvailabilityProbeForTests(null);
  resetAppZoom();
  localStorage.clear();
});

describe("app zoom (PRO-165)", () => {
  it("clamps zoom to 50%–300% in 10% steps and updates --app-zoom", () => {
    expect(APP_ZOOM_PERCENT_OPTIONS[0]).toBe(50);
    expect(APP_ZOOM_PERCENT_OPTIONS[APP_ZOOM_PERCENT_OPTIONS.length - 1]).toBe(300);
    expect(APP_ZOOM_PERCENT_OPTIONS).toHaveLength(26);

    expect(clampAppZoom(0.2)).toBe(0.5);
    expect(clampAppZoom(4.2)).toBe(3);
    expect(clampAppZoom(1.24)).toBe(1.2);

    setAppZoom(2);
    expect(getAppZoom()).toBe(2);
    expect(document.documentElement.style.getPropertyValue("--app-zoom")).toBe("2");

    stepAppZoom(0.1);
    expect(getAppZoom()).toBe(2.1);

    resetAppZoom();
    expect(getAppZoom()).toBe(1);
    expect(document.documentElement.style.getPropertyValue("--app-zoom")).toBe("1");
  });

  it("keeps macOS 78px traffic-light inset unscaled via calc(78px / var(--app-zoom, 1))", () => {
    expect(unscaledTitlebarInset(78)).toBe("calc(78px / var(--app-zoom, 1))");
    expect(unscaledTitlebarInset(8)).toBe(8);
  });
});

describe("code and terminal fonts (PRO-165)", () => {
  it("resolves Geist Mono, iA Writer Mono, installed custom fonts, and missing font fallbacks", () => {
    expect(resolveCodeFont("geist-mono", "")).toEqual({ fontFamily: GEIST_MONO_STACK, missingFont: null });
    expect(resolveCodeFont("ia-writer-mono", "")).toEqual({ fontFamily: IA_WRITER_MONO_STACK, missingFont: null });

    setFontAvailabilityProbeForTests((name) => name === "JetBrains Mono");
    expect(resolveCodeFont("custom", "JetBrains Mono")).toEqual({
      fontFamily: `"JetBrains Mono", ${GEIST_MONO_STACK}`,
      missingFont: null,
    });

    const missing = resolveCodeFont("custom", "Berkeley Mono");
    expect(missing).toEqual({ fontFamily: GEIST_MONO_STACK, missingFont: "Berkeley Mono" });
    const message = missingFontMessage(missing.missingFont!);
    expect(message).toContain("Berkeley Mono");
    expect(message).toContain("Geist Mono");
  });

  it("always appends Symbols Nerd Font Mono fallback to terminal fonts and clamps terminal size 10–20px", () => {
    setFontAvailabilityProbeForTests((name) => name === "FiraCode Nerd Font");

    const defaultStack = resolveTerminalFont("");
    expect(defaultStack.missingFont).toBeNull();
    expect(defaultStack.fontFamily).toContain("Geist Mono Variable");
    expect(defaultStack.fontFamily).toContain(NERD_FONT_FAMILY);

    const installed = resolveTerminalFont("FiraCode Nerd Font");
    expect(installed.missingFont).toBeNull();
    expect(installed.fontFamily.startsWith('"FiraCode Nerd Font",')).toBe(true);
    expect(installed.fontFamily).toContain(NERD_FONT_FAMILY);

    const missing = resolveTerminalFont("Missing Mono");
    expect(missing.missingFont).toBe("Missing Mono");
    expect(missing.fontFamily).toContain("Geist Mono Variable");
    expect(missing.fontFamily).toContain(NERD_FONT_FAMILY);

    expect(clampTerminalFontSize(6)).toBe(10);
    expect(clampTerminalFontSize(28)).toBe(20);
    expect(clampTerminalFontSize(15.4)).toBe(15);

    applyTypographyVars({ codeFont: "ia-writer-mono", codeFontCustom: "", codeLigatures: true, terminalFont: "" });
    expect(document.documentElement.style.getPropertyValue("--font-code")).toBe(IA_WRITER_MONO_STACK);
    expect(document.documentElement.style.getPropertyValue("--font-code-ligatures")).toBe('"liga" 1, "calt" 1');
    expect(document.documentElement.getAttribute("data-code-ligatures")).toBe("on");
  });

  it("wires --font-code, ligatures and --code-theme-bg through CodeMirror and app.css without cascade overrides", () => {
    const codemirrorTs = readFileSync(resolve(__dirname, "./codemirror.ts"), "utf8");
    const appCss = readFileSync(resolve(__dirname, "../styles/app.css"), "utf8");

    expect(codemirrorTs).toContain('fontFamily: "var(--font-code, var(--font-mono))"');
    expect(codemirrorTs).toContain('fontFeatureSettings: "var(--font-code-ligatures)"');
    expect(codemirrorTs).toContain('fontVariantLigatures: "var(--font-code-variant-ligatures)"');
    expect(codemirrorTs).not.toContain('fontFamily: "var(--font-mono)"');

    expect(appCss).toContain("background-color: var(--code-theme-bg, var(--background));");
    expect(appCss).toMatch(/\.prose-chat code:not\(pre code\)\s*\{[^}]*font-family:\s*var\(--font-code,\s*var\(--font-mono\)\);/);
    expect(appCss).toMatch(/\.prose-chat pre\s*\{[^}]*font-family:\s*var\(--font-code,\s*var\(--font-mono\)\);/);
    expect(appCss).toMatch(/\.prose-preview \.prose-chat \[data-streamdown="code-block-body"\] pre\s*\{[^}]*font-family:\s*var\(--font-code,\s*var\(--font-mono\)\);/);
  });
});
