// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tokens = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const dialog = readFileSync(new URL("../components/ui/dialog.tsx", import.meta.url), "utf8");
const controls = readFileSync(new URL("../components/ui/controls.tsx", import.meta.url), "utf8");
const titlebar = readFileSync(new URL("../components/layout/SidebarTitlebar.tsx", import.meta.url), "utf8");
const shell = readFileSync(new URL("../components/layout/AppShell.tsx", import.meta.url), "utf8");

/** The body of the first rule whose selector is exactly `selector`. */
function block(selector: string): string {
  const start = tokens.indexOf(`${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThanOrEqual(0);
  return tokens.slice(start, tokens.indexOf("\n}", start));
}

describe("header motion and overlay tokens", () => {
  it("defines the panel motion tokens once, at the root", () => {
    const root = block(":root");
    expect(root).toContain("--ease-out-soft: cubic-bezier(.32,.72,0,1);");
    expect(root).toContain("--duration-panel: 280ms;");
  });

  it("gives the scrim and the switch thumb a value in both modes", () => {
    for (const mode of ['[data-mode="dark"]', '[data-mode="light"]']) {
      const ramp = block(mode);
      expect(ramp).toMatch(/--scrim:\s*[^;]+;/);
      expect(ramp).toMatch(/--switch-thumb:\s*[^;]+;/);
    }
  });

  it("gives a part drawn in another theme that theme's own solid colour", () => {
    const start = tokens.indexOf("\n[data-theme][data-mode] {");
    expect(start).toBeGreaterThan(0);
    // Before the palettes, so a theme that sets its own solid colour still wins.
    expect(start).toBeLessThan(tokens.indexOf('[data-theme="den"][data-mode="dark"] {'));
    expect(block("[data-theme][data-mode]")).toContain("--primary: var(--ink-strong);");
  });

  it("draws the dialog overlay, the settings fallback and the switch thumb from those tokens, not raw colours", () => {
    expect(dialog).toContain("bg-(--scrim)");
    expect(dialog).not.toContain("bg-black/45");
    expect(shell).not.toContain("bg-black/45");
    expect(shell).toContain("bg-(--scrim)");
    expect(controls).toContain("bg-(--switch-thumb)");
    for (const file of [controls, titlebar]) expect(file).not.toMatch(/\bbg-white\b/);
  });
});
