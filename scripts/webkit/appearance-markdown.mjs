#!/usr/bin/env node
// PRO-168: verify both Default and Tufte markdown preview styles and code theme
// live preview in WebKit. Run after pnpm build.
import { launch, open, report, serve } from "./harness.mjs";

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const style of ["default", "tufte"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1200, height: 820 }, {
      extra: `localStorage.setItem("raccoon.mode", "light");`,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings", exact: true });
    await settings.getByRole("button", { name: "Appearance", exact: true }).click();

    await settings.locator(`[data-markdown-style-option="${style}"]`).click();
    await settings.getByLabel("Code theme").selectOption("dracula");

    const state = await page.evaluate(() => {
      const mdPreview = document.querySelector('[data-testid="markdown-style-preview"]');
      const codePreview = document.querySelector('[data-testid="code-theme-preview"]');
      const mdFont = mdPreview ? getComputedStyle(mdPreview.querySelector(".prose-chat") || mdPreview).fontFamily : "";
      const sidenote = document.querySelector('[data-testid="markdown-preview-sidenote"]');
      return {
        mdStyle: mdPreview?.getAttribute("data-markdown-style"),
        mdFont,
        hasSidenote: !!sidenote,
        codeThemeId: codePreview?.getAttribute("data-code-theme-id"),
        rootCodeTheme: document.documentElement.getAttribute("data-code-theme"),
      };
    });

    const checks = {
      "markdown style preview switches": state.mdStyle === style,
      "tufte uses serif body and side notes; default uses sans": style === "tufte"
        ? /serif|palatino|georgia|iowan|etbook/i.test(state.mdFont) && state.hasSidenote
        : !state.hasSidenote,
      "code theme updates preview and document attribute": state.codeThemeId === "dracula" && state.rootCodeTheme === "dracula",
      "no browser errors": errors.length === 0,
    };
    failed += report(`PRO-168 ${style}`, checks, { state, errors });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
