#!/usr/bin/env node
// PRO-301: Appearance page accent picker, coloured sidebar diffs and light/dark
// shortcut in each theme. Run after pnpm build.
import { launch, open, report, serve } from "./harness.mjs";

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const theme of ["den", "slate", "moss", "ember"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1200, height: 820 }, {
      extra: `localStorage.setItem("raccoon.theme", ${JSON.stringify(theme)});
        localStorage.setItem("raccoon.mode", "dark");
        localStorage.setItem("raccoon.accent", "violet");`,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings", exact: true });
    await settings.getByRole("button", { name: "Appearance", exact: true }).click();
    const accentGroup = settings.getByRole("radiogroup", { name: "Accent" });
    await accentGroup.waitFor();

    const state = await page.evaluate(() => {
      const root = document.documentElement;
      const style = getComputedStyle(document.body);
      const group = document.querySelector('[role="radiogroup"][aria-label="Accent"]');
      const swatches = [...(group?.querySelectorAll('[role="radio"]') ?? [])];
      const defaultSwatch = swatches.find((el) => el.getAttribute("data-theme-default") === "true");
      const rect = group?.getBoundingClientRect();
      return {
        theme: root.getAttribute("data-theme"),
        accent: root.getAttribute("data-accent"),
        accentVar: style.getPropertyValue("--accent").trim(),
        swatchCount: swatches.length,
        hasThemeDefault: !!defaultSwatch,
        overflows: rect ? rect.right > window.innerWidth : true,
      };
    });

    const diffSwitch = settings.getByRole("switch", { name: "Colored sidebar diffs" });
    await diffSwitch.click();
    const diffChecked = await diffSwitch.getAttribute("aria-checked");

    const checks = {
      "theme and accent attributes applied": state.theme === theme && state.accent === "violet",
      "accent custom property is set": state.accentVar.length > 0,
      "theme default accent is marked": state.hasThemeDefault && state.swatchCount >= 7,
      "accent swatches fit within settings column": !state.overflows,
      "colored sidebar diffs switch toggles": diffChecked === "true",
      "no browser errors": errors.length === 0,
    };
    failed += report(`PRO-301 ${theme}`, checks, { state, errors });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
