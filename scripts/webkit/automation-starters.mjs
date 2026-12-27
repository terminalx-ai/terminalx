#!/usr/bin/env node
// The ready-made automations on the Automations page and their one-sentence form:
// - Dark + Light at wide (1280px), narrow (520px) and phone-like (380px) widths: nothing overflows sideways
// - The form fits a low window (560px): its buttons stay reachable, and only its middle scrolls
// - What is turned on is what the sentence says; "All settings" opens the whole editor with it
// Pictures go to TERMINALX_SHOTS, when that names a folder.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AutomationsView } from '/src/components/automations/AutomationsView.tsx';
import { ConfirmDialogHost } from '/src/components/ui/ConfirmDialog.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { bootSessions } from '/src/lib/sessions.ts';
import { bootAutomations } from '/src/lib/automations.ts';
import '/src/styles/app.css';
document.body.dataset.theme = 'den';
document.body.dataset.mode = new URLSearchParams(location.search).get('mode') || 'dark';
await Promise.all([bootSessions, bootAutomations].map((boot) => Promise.race([boot().catch(() => {}), new Promise((done) => setTimeout(done, 3000))])));
createRoot(document.getElementById('root')).render(
  <TooltipProvider><div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><AutomationsView /><ConfirmDialogHost /></div></TooltipProvider>
);
`;

const fixture = `
const a = window.__PW_STUB__.answers;
const list = [];
window.__SAVED__ = [];
window.__LABELS__ = [];
a.automations_list = () => list;
a.automation_issue_states = () => [];
a.automation_runs = () => [];
a.github_repo = 'acme/terminalx';
a.automation_issue_preview = () => [1, 2].map((n) => ({ id: String(n), identifier: '#' + n, title: 'Issue ' + n, url: 'https://github.com/acme/terminalx/issues/' + n, provider: 'github', state: 'OPEN', labels: [], updatedAt: '2026-12-01T00:00:00Z' }));
a.automation_readiness = () => ({ ready: true, items: [] });
a.issue_labels_ensure = (args) => { window.__LABELS__.push(args.labels); return null; };
a.automation_create = ({ input }) => {
  const saved = { ...input, id: 'a-' + (list.length + 1), nextRunAt: '2026-12-28T09:00:00Z', created: '2026-12-25T00:00:00Z', modified: '2026-12-25T00:00:00Z' };
  window.__SAVED__.push(input);
  list.push(saved);
  return saved;
};
`;

const stub = readFileSync(new URL("./tauri-stub.js", import.meta.url), "utf8");
const server = await createCheckServer({
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId: (id) => (id === "/automation-starters.tsx" ? "\0automation-starters.tsx" : undefined),
    load: async (id) => (id === "\0automation-starters.tsx" ? (await transformWithEsbuild(entry, "automation-starters.tsx", { loader: "tsx", jsx: "automatic" })).code : undefined),
    configureServer(srv) {
      srv.middlewares.use("/automation-starters-test", async (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(await srv.transformIndexHtml("/automation-starters-test", '<div id="root"></div><script type="module" src="/automation-starters.tsx"></script>'));
      });
    },
  }],
});

const shots = process.env.TERMINALX_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let browser;
try {
  await server.listen();
  browser = await launch();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/automation-starters-test`;
  for (const mode of ["dark", "light"]) {
    for (const [width, height] of [[1280, 860], [520, 860], [380, 560]]) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: mode });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = (name) => (shots ? page.screenshot({ path: join(shots, `${name}-${width}-${mode}.png`) }) : null);
      const fits = async (what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${what} overflows sideways at ${width}px in ${mode}`);
      await page.addInitScript(`window.__PW_FIXTURE__={cloud:false,localProjects:1};${stub};${fixture}`);
      await page.goto(`${url}?mode=${mode}`);
      await page.getByText("Nothing runs by itself yet").waitFor();
      await fits("the page");
      await shot("starters");

      for (const [open, sentence] of [["Set up: Work on tickets", /gets the label/], ["Set up: Look for upkeep", /an agent looks through/]]) {
        await page.getByRole("button", { name: open }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByText(sentence).waitFor();
        const turnOn = dialog.getByRole("button", { name: "Turn on" });
        await page.waitForFunction(() => [...document.querySelectorAll("[role=dialog] button")].some((button) => button.textContent.trim() === "Turn on" && !button.disabled));
        await fits(open);
        const [box, button] = [await dialog.boundingBox(), await turnOn.boundingBox()];
        assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0 && box.y + box.height <= height + 1, `${open}: the form leaves the ${width}x${height} window in ${mode}`);
        assert.ok(button.y + button.height <= height && button.x + button.width <= width, `${open}: its button is out of reach at ${width}x${height} in ${mode}`);
        assert.ok(await dialog.evaluate((node) => [node, ...node.querySelectorAll("[data-dialog-scroll-area]")].every((each) => each.scrollWidth <= each.clientWidth)), `${open}: the form scrolls sideways at ${width}px in ${mode}`);
        const cut = await dialog.evaluate((node) => [...node.querySelectorAll("[role=combobox], input, button")].filter((each) => each.offsetWidth > 0).some((each) => { const [own, all] = [each.getBoundingClientRect(), node.getBoundingClientRect()]; return own.right > all.right + 1 || own.left < all.left - 1; }));
        assert.equal(cut, false, `${open}: a control is cut off at ${width}px in ${mode}`);
        // The form fades in: a picture before that shows two screens at once.
        await dialog.evaluate((node) => Promise.race([Promise.all(node.getAnimations().map((each) => each.finished.catch(() => {}))), new Promise((done) => setTimeout(done, 1000))]));
        await shot(open.endsWith("tickets") ? "tickets" : "upkeep");
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await dialog.waitFor({ state: "hidden" });
      }

      if (width === 1280) {
        await page.getByRole("button", { name: "Set up: Work on tickets" }).click();
        await page.getByRole("textbox", { name: "Label" }).fill("needs work");
        await page.getByRole("button", { name: "All settings" }).click();
        await page.getByRole("button", { name: "Create" }).waitFor();
        assert.equal(await page.getByPlaceholder("label:raccoon state:open").inputValue(), 'label:"needs work" state:open');
        await shot("all-settings");
        await page.keyboard.press("Escape");
        await page.getByText("Nothing runs by itself yet").waitFor();

        await page.getByRole("button", { name: "Set up: Look for upkeep" }).click();
        await page.waitForFunction(() => [...document.querySelectorAll("[role=dialog] button")].some((button) => button.textContent.trim() === "Turn on" && !button.disabled));
        await page.getByRole("button", { name: "Turn on" }).click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        const [saved, labels] = await page.evaluate(() => [window.__SAVED__, window.__LABELS__]);
        assert.deepEqual(saved[0].tickets, { repo: "acme/terminalx", labels: ["upkeep"], maxOpen: 3 });
        assert.deepEqual(labels, [["upkeep"]]);
      }
      assert.deepEqual(errors, [], `page errors at ${width}px in ${mode}`);
      await page.close();
    }
  }
  console.log("PASS: ready-made automations and their one-sentence form, light and dark, down to 380px");
} finally {
  await browser?.close();
  await server.close();
}
