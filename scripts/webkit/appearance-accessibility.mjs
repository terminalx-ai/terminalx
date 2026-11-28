#!/usr/bin/env node
// PRO-172: colour-vision diff distinguishability, low contrast, reduced motion
// and forced-colors verification in WebKit. Run after pnpm build.
import { launch, open, report, serve } from "./harness.mjs";

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const vision of ["default", "red-green", "blue-yellow"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1200, height: 820 }, {
      extra: `localStorage.setItem("raccoon.mode", "dark");
        localStorage.setItem("raccoon.colourVision", ${JSON.stringify(vision)});
        localStorage.setItem("raccoon.lowContrast", "true");`,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    const tokens = await page.evaluate(() => {
      const root = document.documentElement;
      const style = getComputedStyle(document.body);
      return {
        vision: root.getAttribute("data-colour-vision"),
        lowContrast: root.getAttribute("data-low-contrast"),
        add: style.getPropertyValue("--accent-add").trim(),
        del: style.getPropertyValue("--destructive").trim(),
        warn: style.getPropertyValue("--warning").trim(),
        inkStrong: style.getPropertyValue("--ink-strong").trim(),
      };
    });

    await page.emulateMedia({ reducedMotion: "reduce" });
    const reducedDuration = await page.evaluate(() => {
      const el = document.createElement("div");
      el.className = "animate-pulse-soft";
      document.body.appendChild(el);
      const anim = getComputedStyle(el).animationName;
      el.remove();
      return anim;
    });

    await page.emulateMedia({ reducedMotion: "no-preference", forcedColors: "active" });
    const forcedFocus = await page.evaluate(() => window.matchMedia("(forced-colors: active)").matches);

    const checks = {
      "colour vision attribute matches": vision === "default" ? tokens.vision === null : tokens.vision === vision,
      "low contrast attribute active": tokens.lowContrast === "true",
      "added and removed tokens stay distinct": tokens.add.length > 0 && tokens.del.length > 0 && tokens.add !== tokens.del,
      "reduced motion stops pulsing animations": reducedDuration === "none",
      "forced-colors media query recognized": forcedFocus,
      "no browser errors": errors.length === 0,
    };
    failed += report(`PRO-172 ${vision}`, checks, { tokens, reducedDuration, forcedFocus, errors });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
