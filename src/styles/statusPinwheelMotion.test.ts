// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync(new URL("./app.css", import.meta.url), "utf8");

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string {
  const start = app.indexOf(selector);
  expect(start, selector).toBeGreaterThan(-1);
  const open = app.indexOf("{", start);
  return app.slice(open, app.indexOf("}", open));
}

/** The body of a keyframes block, up to its closing brace. */
function keyframes(name: string): string {
  const start = app.indexOf(`@keyframes ${name} {`);
  expect(start, name).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = app.indexOf("{", start); i < app.length; i++) {
    if (app[i] === "{") depth++;
    if (app[i] === "}" && --depth === 0) return app.slice(start, i + 1);
  }
  return "";
}

const live = (state: string) => rule(`.status-pinwheel[data-motion="live"][data-status-pinwheel="${state}"] .status-pinwheel-dot`);
const still = (state: string) => rule(`.status-pinwheel[data-status-pinwheel="${state}"] .status-pinwheel-dot`);

/** One shape and one motion: four dots in a "+" that light up one after another, clockwise. Nothing turns. */
describe("status mark motion", () => {
  it("never turns: no rotation keyframes and no per-state shapes are left", () => {
    expect(app).not.toMatch(/@keyframes status-pinwheel-(spin|orbit|breathe|think|push|collapse)\b/);
    expect(app).not.toContain("status-pinwheel-rotor");
    expect(app).not.toMatch(/\.status-pinwheel[^{]*\{[^}]*rotate\(/);
    expect(app).not.toMatch(/\.status-pinwheel[^{]*\{[^}]*scale\(/);
  });

  it("the wave lights each dot from faint to full and back", () => {
    const wave = keyframes("status-pinwheel-wave");
    expect(wave).toMatch(/0%,\s*100%\s*\{\s*opacity:\s*0?\.18;\s*\}/);
    expect(wave).toMatch(/35%\s*\{\s*opacity:\s*1;\s*\}/);
    expect(wave).not.toContain("transform");
    const arrive = keyframes("status-pinwheel-arrive");
    expect(arrive).toMatch(/0%\s*\{\s*opacity:\s*0?\.18;\s*\}/);
    expect(arrive).toMatch(/60%,\s*100%\s*\{\s*opacity:\s*1;\s*\}/);
  });

  it("stands still while it waits unseen behind the label of a button", () => {
    expect(rule('.tx-swap > [data-shown="false"] .status-pinwheel[data-motion] .status-pinwheel-dot')).toMatch(/animation:\s*none;/);
  });

  it.each([
    ["working", "1.8s", "0.45s"],
    ["processing", "1.8s", "0.45s"],
    ["loading", "1.8s", "0.45s"],
    ["thinking", "2.6s", "0.65s"],
    ["subagent", "2.2s", "0.55s"],
    ["retrying", "1.8s", "0.45s"],
  ])("%s waves on a %s loop, one dot every %s", (state, period, step) => {
    expect(live(state)).toMatch(new RegExp(`animation:\\s*status-pinwheel-wave ${period.replace(".", "\\.")} ease-in-out infinite both;`));
    expect(live(state)).toContain(`--pinwheel-step: ${step}`);
  });

  it("runs clockwise from the top, and backwards for retrying", () => {
    expect(rule(".status-pinwheel-dot {")).toMatch(/animation-delay:\s*calc\(var\(--pinwheel-arm\) \* var\(--pinwheel-step\)\)/);
    expect(live("retrying")).toMatch(/animation-delay:\s*calc\(\(3 - var\(--pinwheel-arm\)\) \* var\(--pinwheel-step\)\)/);
  });

  it("needs-you and done play one quick pass as they arrive, then hold", () => {
    for (const state of ["needs-you", "done"]) {
      expect(live(state)).toMatch(/animation:\s*status-pinwheel-arrive 0\.9s ease-out 1 both;/);
      expect(live(state)).toContain("--pinwheel-step: 0.12s");
    }
  });

  it("holds queued and offline still and set back", () => {
    expect(still("queued")).toMatch(/opacity:\s*0?\.55;/);
    expect(still("offline")).toMatch(/opacity:\s*0?\.45;/);
    for (const state of ["queued", "offline", "stopped", "failed"]) {
      expect(app).not.toContain(`[data-motion="live"][data-status-pinwheel="${state}"]`);
    }
  });

  it("keeps the still frames under reduced motion", () => {
    const media = app.indexOf("@media (prefers-reduced-motion: reduce) {\n  .status-pinwheel");
    expect(media).toBeGreaterThan(-1);
    expect(app.slice(media, media + 200)).toContain("animation: none !important;");
  });
});
