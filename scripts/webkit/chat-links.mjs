#!/usr/bin/env node
// #210: real mouse/keyboard activation, focus, Settings, and browser routing.
// A page opened in the TerminalX browser is a tab of the workspace: since the
// chat-first sidebar (#484) it is counted in the title bar's tab strip, where a
// browser page's tab is described as "Browser page".
//
// Not checked since the chat-first sidebar (#484): the browser page's row in the
// sidebar tree, which no longer exists; the strip is the only list of tabs.
//
// pnpm build && pnpm exec playwright install webkit && pnpm test:webkit-chat-links
import assert from "node:assert/strict";
import { launch, open, openAgentTab, openConversation, serve, sidebar } from "./harness.mjs";

const server = await serve();
let browser;
try {
  browser = await launch();
  const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true, chatLinks: true }, { width: 1100, height: 720 });
  await openConversation(page, "Local long session");
  await openAgentTab(page, "gemini tab");
  const link = page.getByRole("link", { name: "website", exact: true });
  const chooser = page.getByRole("dialog", { name: "Open website link" });
  const system = chooser.getByRole("button", { name: "Open in system browser", exact: true });
  const internal = chooser.getByRole("button", { name: "Open in TerminalX browser", exact: true });
  const remember = chooser.getByRole("checkbox", { name: "Remember my choice" });
  const opened = () => page.evaluate(() => window.__PW_LINK_OPENS__);
  const browserTabs = page.getByRole("tablist", { name: "Workspace tabs" }).locator('[role="tab"][aria-description^="Browser page"]');
  const focused = (locator) => locator.evaluate((element) => document.activeElement === element);

  await link.click();
  await chooser.waitFor();
  assert.deepEqual(await opened(), { system: [], terminalx: [] });
  assert.equal(await browserTabs.count(), 0);
  const anchorBox = await link.boundingBox();
  const chooserBox = await chooser.boundingBox();
  assert.ok(Math.abs(chooserBox.x - anchorBox.x) < 2, "chooser is anchored to the link");
  assert.ok(Math.min(Math.abs(chooserBox.y - anchorBox.y - anchorBox.height), Math.abs(anchorBox.y - chooserBox.y - chooserBox.height)) < 10);
  if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction((mode) => document.documentElement.dataset.mode === mode, colorScheme);
      await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/${colorScheme}.png`, animations: "disabled" });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.keyboard.press("Escape");
  await chooser.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "website");
  console.log("ok  click opens an anchored chooser without opening a browser; Escape restores the link");

  await page.keyboard.press("Enter");
  await chooser.waitFor();
  assert.ok(await focused(system), "Enter focuses the first action");
  await page.keyboard.press("Tab");
  assert.ok(await focused(internal), `Tab reaches TerminalX; focus: ${await page.evaluate(() => document.activeElement?.outerHTML)}`);
  await page.keyboard.press("Tab");
  assert.ok(await focused(remember), "Tab reaches Remember my choice");
  await page.keyboard.press("Space");
  assert.ok(await remember.isChecked());
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await chooser.waitFor({ state: "hidden" });
  assert.deepEqual(await opened(), { system: ["https://example.test/docs"], terminalx: [] });
  assert.equal(await browserTabs.count(), 0, "system browser creates no browser tab");
  assert.equal(await page.evaluate(() => window.__PW_STUB__.settingsFile.preferences.linkBrowser), "system");
  await link.click();
  assert.equal(await chooser.count(), 0);
  assert.equal((await opened()).system.length, 2);
  console.log("ok  keyboard selection remembers the system browser; subsequent clicks open directly without a browser tab");

  await (await sidebar(page)).getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Browser and links", exact: true }).click();
  const preference = page.getByRole("radiogroup", { name: "Open website links in" });
  assert.equal(await preference.getByRole("radio").count(), 3);
  await preference.focus();
  await page.keyboard.press("ArrowRight"); // System -> TerminalX
  assert.equal(await preference.getByRole("radio", { name: "TerminalX", exact: true }).getAttribute("aria-checked"), "true");
  await page.keyboard.press("ArrowRight"); // TerminalX -> Ask
  assert.equal(await preference.getByRole("radio", { name: "Ask", exact: true }).getAttribute("aria-checked"), "true");
  await page.getByRole("button", { name: "Close Settings", exact: true }).click();
  await link.click();
  await chooser.waitFor();
  // Radix listens for a press outside the chooser from a zero-delay timer, set by the effect that runs before the one
  // that focuses the chooser. Clicked before that timer ran (a busy Linux runner, main's run 45414596732), the press was
  // not seen and the chooser stayed open. So: focus inside it, then a timer set after Radix's has run.
  await page.waitForFunction(() => document.querySelector('[role="dialog"][aria-label="Open website link"]')?.contains(document.activeElement));
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  await page.mouse.click(800, 45);
  await chooser.waitFor({ state: "hidden" });
  assert.equal((await opened()).system.length, 2);
  console.log("ok  all three Settings values are keyboard accessible; Ask every time restores the chooser; outside click dismisses it");

  await link.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in System browser", exact: true }).click();
  assert.equal((await opened()).system.length, 3);
  assert.equal((await opened()).terminalx.length, 0);
  await link.click();
  await remember.check();
  await internal.click();
  await page.waitForFunction(() => window.__PW_LINK_OPENS__.terminalx.length === 1);
  // A TerminalX-browser link opens in the right panel's Browser tab, beside the chat, not as a tab of the session.
  const panelBrowser = page.getByTestId("panel-core-tab-browser");
  await panelBrowser.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="panel-core-tab-browser"]')?.getAttribute("aria-selected") === "true");
  assert.equal(await browserTabs.count(), 0, "no browser page tab in the session tab strip");
  assert.deepEqual((await opened()).terminalx, [{ workspace: "/repos/p0", url: "https://example.test/docs" }]);
  console.log("ok  context menu still opens the system browser; choosing TerminalX opens its workspace browser page in the right panel's Browser tab, not the session tab strip");
  await page.reload();
  await sidebar(page);
  const saved = await page.evaluate(() => window.__PW_STUB__.settingsFile.preferences);
  assert.equal(saved.linkBrowser, "terminalx");
  assert.equal(saved.linkBrowserChosen, true);
  console.log("ok  a remembered TerminalX choice survives reloading and the legacy preference migration");
} finally {
  await browser?.close();
  server.close();
}
