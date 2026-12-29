#!/usr/bin/env node
// The model picker in real WebKit: one menu for a new session and a running chat, one Favourites list,
// and the choice shown when a favourite belongs to another agent. Dark and light, wide and narrow.
//
//   node scripts/webkit/model-picker.mjs                       assertions on; any failure exits non-zero
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/model-picker.mjs  screenshots only (for a tree without the change)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                            where the captures go (a temp folder otherwise)
//   PROOF_SCENES=01,03                                         run only these scenes
//
// Captures are named <nn>-<slug>-<width>-<theme>.png. Synthetic data only; nothing is contacted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY === "1";
const ONLY = process.env.PROOF_SCENES ? new Set(process.env.PROOF_SCENES.split(",").map((s) => s.trim().padStart(2, "0"))) : null;
const THEMES = ["dark", "light"];
const WIDTHS = { wide: 1280, narrow: 560 };
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS ?? await mkdtemp(join(tmpdir(), "terminalx-model-picker-"));
await mkdir(shots, { recursive: true });
const stubSource = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");

class Skip extends Error {}
const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}
async function need(locator, what, timeout = 15_000) {
  try {
    await locator.first().waitFor({ timeout });
    return true;
  } catch {
    if (CAPTURE_ONLY) {
      console.log(`  note: ${what} not found`);
      return false;
    }
    throw new Error(`${what} not found`);
  }
}
async function shot(page, nn, slug, width, theme) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  await page.screenshot({ path: join(shots, `${nn}-${slug}-${width}-${theme}.png`), animations: "disabled" });
}

const claude = (id, label, isDefault = false) => ({ id, label, harness: "claude", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", acceptsImages: true, isDefault, upgrade: null, description: null });
const MODELS = [
  claude("claude-opus-5-5", "Opus 5.5", true),
  claude("claude-sonnet-5-5", "Sonnet 5.5"),
  claude("claude-haiku-5", "Haiku 5"),
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", harness: "codex", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
  { id: "gemini-4-neon", label: "Gemini 4 Neon", harness: "antigravity", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: true, upgrade: null, description: null },
];
const HARNESSES = [
  { id: "claude", name: "Claude Code", available: true, installHint: "" },
  { id: "codex", name: "Codex", available: true, installHint: "" },
  { id: "antigravity", name: "Antigravity", available: true, installHint: "" },
];

// What an earlier version saved: two favourite slots, one Quick Slot and one starred model.
// The unified list reads all of them, so these show as one Favourites list on the branch.
const LEGACY_FAVOURITES = {
  "raccoon.prefs": { favouriteModelSlots: [{ agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false }, { agent: "codex", model: "gpt-6.1-sol", effort: "medium", fast: false }, null, null, null] },
  "terminalx:model-loadouts:v1": {
    version: 1,
    slots: [{ provider: "antigravity", model: "gemini-4-neon", effort: null, label: "Gemini 4 Neon" }, null, null, null, null],
    favorites: [{ provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", addedAt: "2026-12-01T09:00:00.000Z" }],
  },
};

const SHARED = String.raw`
import React from 'react';
import '/src/styles/app.css';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
export const Frame = ({ children }) => (
  <TooltipProvider><div className="flex h-dvh flex-col justify-end bg-background text-foreground">{children}</div></TooltipProvider>
);
`;

const SCENES = {
  composer: String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Composer } from '/src/components/chat/Composer.tsx';
import { Frame } from '/proof-shared.tsx';
const tab = { id: 'tab-chat', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'manual', status: 'idle', created: '', modified: '' };
const unified = ${JSON.stringify(MODELS.map((m) => ({ provider: m.harness, model: m.id, label: m.label, efforts: m.efforts, defaultEffort: m.defaultEffort })))};
window.__switches = [];
function App() {
  const [draft, setDraft] = useState('');
  return <Frame>
    <Composer tab={tab} busy={false} hasConversation draft={draft} onDraftChange={setDraft}
      files={{ key: 'repo', search: async () => [] }} unifiedModels={unified}
      onSend={() => {}} onStop={() => {}} onSetModel={() => {}} onSetEffort={() => {}} onSetMode={() => {}} onSetFastMode={() => {}}
      onApplyFavouriteSlot={(slot) => window.__switches.push(slot)} onApplyModelLoadout={(slot) => window.__switches.push(slot)}
      onSwitchModel={(req) => window.__switches.push(req)} />
  </Frame>;
}
createRoot(document.getElementById('root')).render(<App/>);
`,
  newSession: String.raw`
import React from 'react';
import { createRoot } from 'react-dom/client';
import { NewSessionView } from '/src/components/session/NewSessionView.tsx';
import { bootSessions } from '/src/lib/sessions.ts';
import { Frame } from '/proof-shared.tsx';
await Promise.race([bootSessions().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]);
createRoot(document.getElementById('root')).render(<Frame><NewSessionView quick /></Frame>);
`,
  switchDialog: String.raw`
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CrossAgentSwitchDialog } from '/src/components/session/CrossAgentSwitchDialog.tsx';
import { Frame } from '/proof-shared.tsx';
createRoot(document.getElementById('root')).render(<Frame>
  <CrossAgentSwitchDialog open fromAgent="Claude Code" toAgent="Antigravity" toModel="Gemini 4 Neon" onContinue={() => {}} onNewTab={() => {}} onCancel={() => {}} />
</Frame>);
`,
};

const server = await createCheckServer({
  logLevel: "error",
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId(id) {
      if (id === "/proof-shared.tsx") return "\0proof-shared.tsx";
      const name = /^\/scene-(\w+)\.tsx$/.exec(id)?.[1];
      if (name && SCENES[name]) return `\0scene-${name}.tsx`;
    },
    async load(id) {
      if (id === "\0proof-shared.tsx") return (await transformWithEsbuild(SHARED, "proof-shared.tsx", { loader: "tsx", jsx: "automatic" })).code;
      const name = /^\0scene-(\w+)\.tsx$/.exec(id)?.[1];
      if (name) return (await transformWithEsbuild(SCENES[name], `scene-${name}.tsx`, { loader: "tsx", jsx: "automatic" })).code;
    },
    configureServer(srv) {
      srv.middlewares.use("/picker-page", async (request, response) => {
        const name = new URL(request.url, "http://x").searchParams.get("scene");
        response.setHeader("Content-Type", "text/html");
        response.end(await srv.transformIndexHtml("/picker-page", `<div id="root"></div><script type="module" src="/scene-${name}.tsx"></script>`));
      });
    },
  }],
});

let browser;
let port;
async function openScene(name, theme, width, { seed = null } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, colorScheme: theme });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  const fixture = `
const a = window.__PW_STUB__.answers;
a.list_models = () => ${JSON.stringify(MODELS)};
a.list_harnesses = () => ${JSON.stringify(HARNESSES)};
a.list_projects = () => ({ projects: [], lastSelected: null });
a.list_sessions = () => [];
a.check_agent_readiness = () => ({ state: 'ready', checkedAt: null, version: '1.0.0' });
a.data_privacy_status = () => ({ enabled: false, managed: false });
try {
  localStorage.clear();
  const seed = ${JSON.stringify(seed)};
  const prefs = { lastAgent: 'claude', lastModel: { claude: 'claude-opus-5-5' }, lastEffort: { claude: 'high' }, ...(seed?.['raccoon.prefs'] ?? {}) };
  localStorage.setItem('raccoon.prefs', JSON.stringify(prefs));
  if (seed?.['terminalx:model-loadouts:v1']) localStorage.setItem('terminalx:model-loadouts:v1', JSON.stringify(seed['terminalx:model-loadouts:v1']));
} catch {}
document.addEventListener('DOMContentLoaded', () => { document.documentElement.setAttribute('data-theme', 'den'); document.documentElement.setAttribute('data-mode', ${JSON.stringify(theme)}); });
`;
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 0 };\n${stubSource}\n${fixture}`);
  await page.goto(`http://127.0.0.1:${port}/picker-page?scene=${name}`);
  return { page, errors };
}

async function scene(nn, slug, fn) {
  if (ONLY && !ONLY.has(nn)) return;
  const problems = [];
  let skipped = null;
  for (const theme of THEMES) {
    for (const [widthName, width] of Object.entries(WIDTHS)) {
      try {
        await fn({ theme, widthName, width });
      } catch (error) {
        if (error instanceof Skip) { skipped = error.message; break; }
        problems.push(`${theme}/${widthName}: ${String(error?.message ?? error).split("\n")[0]}`);
      }
    }
    if (skipped) break;
  }
  const name = `${nn}-${slug}`;
  if (skipped) console.log(`SKIP ${name}: ${skipped}`);
  else if (problems.length && CAPTURE_ONLY) console.log(`SKIP ${name}: ${problems.join("; ")}`);
  else if (problems.length) { console.log(`FAIL ${name}: ${problems.join("; ")}`); failures.push(name); }
  else console.log(`${CAPTURE_ONLY ? "DONE" : "PASS"} ${name}`);
}

/** The order of the menu's top-level sections, read from their test ids. */
const sectionOrder = (page) => page.evaluate(() => {
  const menu = document.querySelector('[role="menu"]');
  if (!menu) return [];
  return [...menu.querySelectorAll("[data-picker-section]")].map((el) => el.getAttribute("data-picker-section"));
});

try {
  await server.listen();
  port = server.httpServer.address().port;
  browser = await launch();

  await scene("01", "new-session-picker", async ({ theme, widthName, width }) => {
    const { page, errors } = await openScene("newSession", theme, width, { seed: LEGACY_FAVOURITES });
    try {
      if (!(await need(page.getByTestId("agent-menu"), "the new-session model button"))) return;
      await page.getByTestId("agent-menu").click();
      await need(page.locator('[role="menu"]'), "the open menu");
      await page.waitForTimeout(150);
      const order = await sectionOrder(page);
      check(JSON.stringify(order.filter((s) => s !== "account")) === JSON.stringify(["search", "favourites", "agent", "model", "effort"]), `new-session sections in order, got ${order.join(",")}`);
      check(await page.getByTestId("model-picker-favourites").count() === 1, "one Favourites section");
      await shot(page, "01", "new-session-picker", widthName, theme);
      check(errors.length === 0, `page errors: ${errors.map((e) => e.message).join("; ")}`);
    } finally { await page.close(); }
  });

  await scene("02", "running-picker-favourites", async ({ theme, widthName, width }) => {
    const { page, errors } = await openScene("composer", theme, width, { seed: LEGACY_FAVOURITES });
    try {
      await need(page.getByTestId("model-picker").filter({ hasText: "Opus 5.5" }), "the composer model button");
      await page.getByTestId("model-picker").click();
      await need(page.locator('[role="menu"]'), "the open menu");
      await page.waitForTimeout(150);
      const order = await sectionOrder(page);
      check(JSON.stringify(order) === JSON.stringify(["search", "favourites", "agent", "model", "effort", "fast"]), `running sections in order, got ${order.join(",")}`);
      // Every saved model from the old stores, once, under one heading spelled one way.
      const favourites = page.getByTestId("model-picker-favourites");
      check(await favourites.locator("[data-favourite-row]").count() === 4, "four favourites from the old stores");
      const text = await page.locator('[role="menu"]').innerText();
      check(!/Favorites|Quick Slots|All providers/.test(text), "no second list, US spelling, Quick Slots or All providers");
      check(await favourites.getByRole("button", { name: "Add current model to favourites" }).count() === 1, "the + icon button");
      check(await favourites.getByRole("button", { name: "Edit favourites" }).count() === 1, "the edit icon button");
      // Another agent's model says it opens a new tab.
      check(await favourites.locator('[data-opens-new-tab="true"]').count() === 2, "two favourites open a new tab");
      await shot(page, "02", "running-picker-favourites", widthName, theme);
      check(errors.length === 0, `page errors: ${errors.map((e) => e.message).join("; ")}`);
    } finally { await page.close(); }
  });

  await scene("03", "running-picker-empty", async ({ theme, widthName, width }) => {
    const { page, errors } = await openScene("composer", theme, width);
    try {
      await need(page.getByTestId("model-picker").filter({ hasText: "Opus 5.5" }), "the composer model button");
      await page.getByTestId("model-picker").click();
      await need(page.locator('[role="menu"]'), "the open menu");
      await page.waitForTimeout(150);
      check(await page.getByTestId("model-picker-favourites").count() === 0, "no Favourites until there is one");
      check(await page.getByRole("button", { name: /^Star / }).count() > 0, "a star on each model");
      await shot(page, "03", "running-picker-empty", widthName, theme);
      check(errors.length === 0, `page errors: ${errors.map((e) => e.message).join("; ")}`);
    } finally { await page.close(); }
  });

  await scene("04", "cross-agent-choice", async ({ theme, widthName, width }) => {
    const { page, errors } = await openScene("switchDialog", theme, width);
    try {
      if (!(await need(page.getByRole("dialog"), "the cross-agent choice dialog", 8000))) {
        // A tree without the dialog: show what picking another agent's favourite looks like there instead.
        await page.close();
        const fallback = await openScene("composer", theme, width, { seed: LEGACY_FAVOURITES });
        try {
          await need(fallback.page.getByTestId("model-picker"), "the composer model button");
          await fallback.page.getByTestId("model-picker").click();
          await fallback.page.waitForTimeout(250);
          await shot(fallback.page, "04", "cross-agent-choice", widthName, theme);
        } finally { await fallback.page.close(); }
        return;
      }
      const dialog = page.getByRole("dialog");
      check(await dialog.getByRole("button", { name: "Continue this chat in Antigravity · Gemini 4 Neon" }).count() === 1, "the continue choice");
      check(await dialog.getByRole("button", { name: "New empty Antigravity tab" }).count() === 1, "the new-tab choice");
      check(await dialog.getByRole("button", { name: "Cancel" }).count() === 1, "cancel");
      const focused = await page.evaluate(() => document.activeElement?.textContent ?? "");
      check(focused.startsWith("Continue this chat"), `initial focus on Continue, got "${focused}"`);
      await shot(page, "04", "cross-agent-choice", widthName, theme);
      check(errors.length === 0, `page errors: ${errors.map((e) => e.message).join("; ")}`);
    } finally { if (!page.isClosed()) await page.close(); }
  });
  // The side used to follow the menu's height: it opened up in one window, down in the next, and
  // jumped across the button when an agent with more models was picked.
  await scene("05", "new-session-side", async ({ theme, widthName, width }) => {
    const { page, errors } = await openScene("newSession", theme, width, { seed: LEGACY_FAVOURITES });
    try {
      const button = page.getByTestId("agent-menu");
      await need(button, "the new-session model button");
      const side = async (when) => {
        await page.waitForTimeout(150);
        const [menu, anchor] = await Promise.all([page.locator('[role="menu"]').boundingBox(), button.boundingBox()]);
        check(menu && anchor && menu.y + menu.height <= anchor.y, `${when}: the menu is above its button (menu ends at ${Math.round(menu?.y + menu?.height)}, button starts at ${Math.round(anchor?.y)})`);
        check(menu.y >= 0 && menu.x >= 0 && menu.x + menu.width <= width, `${when}: the menu is inside the window`);
      };
      for (const height of [680, 820, 1100]) {
        await page.setViewportSize({ width, height });
        await button.click();
        await need(page.locator('[role="menu"]'), "the open menu");
        await side(`${height} high`);
        for (const agent of ["antigravity", "codex", "claude"]) {
          await page.getByTestId(`model-picker-agent-${agent}`).click();
          await side(`${height} high, ${agent}`);
        }
        if (height === 820) await shot(page, "05", "new-session-side", widthName, theme);
        await page.keyboard.press("Escape");
        await page.locator('[role="menu"]').waitFor({ state: "detached" });
      }
      check(errors.length === 0, `page errors: ${errors.map((e) => e.message).join("; ")}`);
    } finally { await page.close(); }
  });
} finally {
  await browser?.close();
  await server.close();
}

console.log(`screenshots: ${shots}`);
if (failures.length) {
  console.error(`${failures.length} scene(s) failed: ${failures.join(", ")}`);
  process.exit(1);
}
