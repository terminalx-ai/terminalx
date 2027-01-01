#!/usr/bin/env node
// PRO-165: verify layout and unscaled traffic-light inset at 50%, 100% and 200%
// app zoom in WebKit. Run after pnpm build.
import { launch, open, report, serve } from "./harness.mjs";

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const zoom of [0.5, 1, 2]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1200, height: 820 }, {
      extra: `localStorage.setItem("terminalx.zoom", ${JSON.stringify(String(zoom))});`,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("button", { name: "Appearance", exact: true }).click();
    await settings.getByRole("button", { name: "Code and terminals", exact: true }).click();
    await settings.getByTestId("terminal-font-preview").waitFor();
    await settings.getByRole("combobox", { name: "App zoom", exact: true }).waitFor();

    const metrics = await page.evaluate(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const appZoom = Number(rootStyle.getPropertyValue("--app-zoom").trim() || "1");
      const titlebar = document.querySelector('[data-tauri-drag-region="deep"]');
      const paddingLeft = titlebar ? parseFloat(getComputedStyle(titlebar).paddingLeft) : 0;
      const select = document.querySelector('select[aria-label="App zoom"]');
      const codePreview = document.querySelector('[data-testid="code-font-preview"]');
      const termPreview = document.querySelector('[data-testid="terminal-font-preview"]');
      return {
        appZoom,
        paddingLeft,
        physicalInset: Math.round(paddingLeft * appZoom),
        selectedZoom: select ? select.value : null,
        hasCodePreview: !!codePreview,
        hasTermPreview: !!termPreview,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    const checks = {
      "CSS --app-zoom matches stored zoom": Math.abs(metrics.appZoom - zoom) < 0.01,
      "App zoom select displays percentage": metrics.selectedZoom === String(Math.round(zoom * 100)),
      "titlebar inset stays unscaled in physical pixels": metrics.physicalInset <= 80,
      "code and terminal previews render": metrics.hasCodePreview && metrics.hasTermPreview,
      "no horizontal overflow": !metrics.horizontalOverflow,
      "no browser errors": errors.length === 0,
    };
    failed += report(`PRO-165 ${Math.round(zoom * 100)}%`, checks, { metrics, errors });
    if (zoom === 2) {
      await page.keyboard.press("Escape");
      await settings.waitFor({ state: "hidden" });
      // Native zoom halves the available CSS pixels in a 760 × 520 window.
      await page.setViewportSize({ width: 380, height: 260 });
      const show = page.getByRole("button", { name: "Show sidebar", exact: true });
      const nav = page.locator('[data-testid="panel-presence"][data-side="left"]');
      await nav.waitFor({ state: "hidden" });
      await show.click();
      await nav.waitFor();
      await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
      await nav.waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 1200, height: 820 });
      await nav.waitFor();
      failed += report("Restore normal navigation after zoom", {
        "saved sidebar remains open": await nav.isVisible(),
      }, {});
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
