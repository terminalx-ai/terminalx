#!/usr/bin/env node
// The composer's command chip (I15, composer side), in the desktop's WebKit, dark and light. The sent /swarm bubble
// has its baseline check in pr-chat-shell-usage.mjs (scene 08); this is the chip a picked command becomes while it is
// still being typed. The real Composer with the app's CSS, on a Vite dev server (no build):
//   01 `/review` then typed text, at 1440 and 480 wide: the chip sits on the first text line (vertically centred
//      in it, inside it), its word shares the typed text's baseline, it starts where the text does and the text
//      starts after it;
//   02 `/swarm`: the same, with the swarm's 14px bee inside the chip and inside the line;
//   03 a draft long enough to wrap at 480 wide: the chip stays on the first line, the second line starts at the
//      text's left edge (no indent), and nothing scrolls sideways.
//
//   node scripts/webkit/composer-command-chip.mjs                      assertions on; any failure exits non-zero
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/composer-command-chip.mjs  screenshots only (for a tree without the change)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                                     where the captures go (a temp folder otherwise)
//   PROOF_SCENES=01,03                                                  run only these scenes
//
// Captures are named <nn>-<slug>-<theme>.png. Synthetic data only; nothing is contacted.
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
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS ?? await mkdtemp(join(tmpdir(), "terminalx-command-chip-"));
await mkdir(shots, { recursive: true });
const stubSource = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");

// ---------------------------------------------------------------------------------------------------------------
// Assertions that stand down in capture-only mode.

const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) {
    console.log(`  note: ${message}`);
    return false;
  }
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}
async function shot(page, nn, slug, theme, options = {}) {
  await page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((a) => a.finished.catch(() => {}))])).catch(() => {});
  await page.screenshot({ path: join(shots, `${nn}-${slug}-${theme}.png`), animations: "disabled", ...options });
}
/** A clip around `locator` with `pad` px of context, kept inside the viewport. */
async function around(page, locator, pad = 24) {
  const box = await locator.boundingBox();
  if (!box) return undefined;
  const { width, height } = page.viewportSize();
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  return { x, y, width: Math.min(width - x, box.width + pad * 2), height: Math.min(height - y, box.height + pad * 2) };
}

const results = [];
async function scene(nn, slug, fn) {
  if (ONLY && !ONLY.has(nn)) return;
  const name = `${nn}-${slug}`;
  const problems = [];
  for (const theme of THEMES) {
    try {
      await fn(theme);
    } catch (error) {
      problems.push(`${theme}: ${String(error?.message ?? error).split("\n")[0]}`);
    }
  }
  if (problems.length && CAPTURE_ONLY) {
    console.log(`SKIP ${name}: ${problems.join("; ")}`);
    results.push({ name, state: "skip" });
  } else if (problems.length) {
    console.log(`FAIL ${name}: ${problems.join("; ")}`);
    failures.push(name);
    results.push({ name, state: "fail" });
  } else {
    console.log(`${CAPTURE_ONLY ? "DONE" : "PASS"} ${name}`);
    results.push({ name, state: "pass" });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The page: the real Composer in a chat tab, two commands of its own beside the built-in ones (/swarm among them).

const ENTRY = String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/app.css';
import { Composer } from '/src/components/chat/Composer.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
const tab = { id: 'tab-chip', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'manual', status: 'idle', created: '', modified: '' };
const noop = () => {};
const commandList = { commands: [{ name: 'review', description: 'Review a pull request', source: 'builtin' }, { name: 'deploy-check', description: 'Check a deploy', source: 'skill' }], note: null };
const commandSource = { key: 'chip', known: () => commandList, load: async () => commandList };
function App() {
  const [draft, setDraft] = useState('');
  return <TooltipProvider>
    <div className="flex h-dvh flex-col justify-end bg-background text-foreground">
      <Composer tab={tab} busy={false} hasConversation draft={draft} onDraftChange={setDraft}
        files={{ key: 'repo', search: async () => [] }}
        commands={commandSource} allowSwarm
        contextUsed={12000} contextMax={100000}
        onSend={noop} onStop={noop} onSetModel={noop} onSetEffort={noop} onSetMode={noop}/>
    </div>
  </TooltipProvider>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;

const claude = (id, label, isDefault = false) => ({ id, label, harness: "claude", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", acceptsImages: true, isDefault, upgrade: null, description: null });
const models = [claude("claude-opus-5-5", "Opus 5.5", true), claude("claude-sonnet-5-5", "Sonnet 5.5")];

const server = await createCheckServer({
  logLevel: "error",
  server: { host: "127.0.0.1", hmr: false },
  plugins: [{
    resolveId(id) { if (id === "/command-chip-entry.tsx") return "\0command-chip-entry.tsx"; },
    async load(id) {
      if (id === "\0command-chip-entry.tsx") return (await transformWithEsbuild(ENTRY, "command-chip-entry.tsx", { loader: "tsx", jsx: "automatic" })).code;
    },
    configureServer(server) {
      server.middlewares.use("/command-chip-page", async (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(await server.transformIndexHtml("/command-chip-page", '<div id="root"></div><script type="module" src="/command-chip-entry.tsx"></script>'));
      });
    },
  }],
});

async function openComposer(browser, theme, width) {
  const page = await browser.newPage({ viewport: { width, height: 700 }, colorScheme: theme });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${stubSource}\n`
    + `window.__PW_STUB__.answers.list_models = ${JSON.stringify(models)};\n`
    + `document.addEventListener('DOMContentLoaded', () => { document.documentElement.setAttribute('data-theme', 'den'); document.documentElement.setAttribute('data-mode', ${JSON.stringify(theme)}); });`);
  // A cold Vite optimises dependencies on the first load.
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/command-chip-page`, { timeout: 240_000 });
  await page.locator("[data-composer-box]").waitFor({ timeout: 240_000 });
  await page.evaluate(() => document.fonts.ready);
  page.errors = errors;
  return page;
}

/** Types `/<query>`, picks `/<command>` from the menu and types `rest` after it; returns the chip. */
async function pickCommand(page, query, command, rest) {
  const box = page.locator("textarea");
  await box.fill(`/${query}`);
  const option = page.getByRole("option", { name: new RegExp(`/${command}`) });
  await option.waitFor();
  await option.click();
  const chip = page.getByTestId("composer-command-chip");
  await chip.waitFor();
  await box.press("End");
  await page.keyboard.type(rest);
  await page.waitForTimeout(50);
  return chip;
}

/**
 * Where the chip and the typed text are drawn. The textarea's own text has no box, so a mirror with its computed
 * text styles is laid over it holding the same draft: the first visible character after the hidden `/command `
 * gives the typed text's baseline (a zero-height inline-block probe sits on the baseline) and its left edge.
 */
const measure = (page) => page.evaluate(() => {
  const area = document.querySelector("textarea");
  const chip = document.querySelector('[data-testid="composer-command-chip"]');
  const pill = chip?.firstElementChild;
  const word = pill?.querySelector("span.truncate") ?? pill?.lastElementChild;
  const icon = pill?.querySelector("svg");
  if (!area || !chip || !pill || !word) return null;
  const style = getComputedStyle(area);
  const a = area.getBoundingClientRect();
  const mirror = document.createElement("div");
  for (const prop of ["font", "letterSpacing", "lineHeight", "textIndent", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "boxSizing", "tabSize", "wordSpacing", "textTransform"]) {
    mirror.style[prop] = style[prop];
  }
  Object.assign(mirror.style, {
    position: "fixed", left: `${a.left}px`, top: `${a.top - area.scrollTop}px`, width: `${a.width}px`, margin: "0",
    whiteSpace: "pre-wrap", overflowWrap: "break-word", wordBreak: style.wordBreak, borderStyle: "solid", borderColor: "transparent",
    visibility: "hidden", pointerEvents: "none",
  });
  const text = area.value;
  const start = text.indexOf(" ") + 1;
  const probe = document.createElement("span");
  probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
  const tail = document.createElement("span");
  tail.textContent = text.slice(start);
  mirror.append(document.createTextNode(text.slice(0, start)), probe, tail);
  document.body.append(mirror);
  const textBaseline = probe.getBoundingClientRect().bottom;
  const textLeft = probe.getBoundingClientRect().left;
  const lines = [...tail.getClientRects()].map((r) => ({ left: r.left, top: r.top, bottom: r.bottom }));
  mirror.remove();
  const baseline = (el) => {
    const p = document.createElement("span");
    p.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    el.prepend(p);
    const y = p.getBoundingClientRect().bottom;
    p.remove();
    return y;
  };
  const lineHeight = parseFloat(style.lineHeight);
  const lineTop = a.top + parseFloat(style.paddingTop) + parseFloat(style.borderTopWidth) - area.scrollTop;
  const composer = document.querySelector("[data-composer-box]").getBoundingClientRect();
  return {
    word: word.textContent,
    chip: chip.getBoundingClientRect().toJSON(),
    pill: pill.getBoundingClientRect().toJSON(),
    icon: icon ? icon.getBoundingClientRect().toJSON() : null,
    bee: !!pill.querySelector('[data-testid="slash-icon-swarm-bee"]'),
    wordBaseline: baseline(word),
    textBaseline,
    textLeft,
    lines,
    line: { top: lineTop, bottom: lineTop + lineHeight, height: lineHeight },
    textStart: a.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
    area: a.toJSON(),
    composer: composer.toJSON(),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});

const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
const centre = (r) => (r.top + r.bottom) / 2;

/** What every chip must hold, whatever the command. */
function checkChip(m, label, word) {
  check(!!m, `${label}: chip and text measured`);
  if (!m) return;
  check(m.word === word, `${label}: chip names /${word} (${m.word})`);
  check(m.pill.top >= m.line.top - 0.5 && m.pill.bottom <= m.line.bottom + 0.5, `${label}: chip inside the first text line ${JSON.stringify({ pill: m.pill, line: m.line })}`);
  check(Math.abs(centre(m.pill) - centre(m.line)) <= 1, `${label}: chip centred on the first text line (${centre(m.pill).toFixed(2)} vs ${centre(m.line).toFixed(2)})`);
  check(Math.abs(m.wordBaseline - m.textBaseline) <= 1, `${label}: chip word and typed text share a baseline (${m.wordBaseline.toFixed(2)} vs ${m.textBaseline.toFixed(2)})`);
  check(Math.abs(m.chip.left - m.textStart) <= 1, `${label}: chip starts where the text does (${m.chip.left} vs ${m.textStart})`);
  check(m.textLeft >= m.pill.right - 0.5, `${label}: typed text starts after the chip (${m.textLeft} vs ${m.pill.right})`);
  check(inside(m.chip, m.area) && inside(m.chip, m.composer), `${label}: chip inside the input`);
  check(m.overflow <= 1, `${label}: no sideways scroll (${m.overflow})`);
}

let browser;
try {
  await server.listen();
  browser = await launch();

  // 01: /review and typed text, wide and narrow.
  await scene("01", "command-chip", async (theme) => {
    for (const width of [1440, 480]) {
      const page = await openComposer(browser, theme, width);
      try {
        await pickCommand(page, "rev", "review", "the open PR");
        const m = await measure(page);
        if (process.env.WEBKIT_DEBUG) console.log(width, theme, JSON.stringify(m));
        await shot(page, "01", `command-chip-${width}`, theme, { clip: await around(page, page.locator("[data-composer-box]"), 16) });
        checkChip(m, `${theme} ${width}`, "review");
        check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
      } finally { await page.close(); }
    }
  });

  // 02: /swarm: its bee inside the chip and the line.
  await scene("02", "swarm-chip", async (theme) => {
    const page = await openComposer(browser, theme, 1440);
    try {
      await pickCommand(page, "swa", "swarm", "print 1-1000 through 10 agents");
      const m = await measure(page);
      if (process.env.WEBKIT_DEBUG) console.log(theme, JSON.stringify(m));
      await shot(page, "02", "swarm-chip", theme, { clip: await around(page, page.locator("[data-composer-box]"), 16) });
      checkChip(m, `${theme} swarm`, "swarm");
      check(m?.bee === true, `${theme}: the /swarm chip shows the bee`);
      if (m?.icon) check(inside(m.icon, m.pill) && m.icon.top >= m.line.top - 0.5 && m.icon.bottom <= m.line.bottom + 0.5, `${theme}: the bee sits inside the chip and the line ${JSON.stringify(m.icon)}`);
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });

  // 03: a long draft wraps at 480: the chip stays on line one, line two starts at the text's left edge.
  await scene("03", "command-chip-wrapped", async (theme) => {
    const page = await openComposer(browser, theme, 480);
    try {
      await pickCommand(page, "rev", "review", "the open PR and say which of the failing checks is flaky and which one is a real regression");
      const m = await measure(page);
      if (process.env.WEBKIT_DEBUG) console.log(theme, JSON.stringify(m));
      await shot(page, "03", "command-chip-wrapped", theme, { clip: await around(page, page.locator("[data-composer-box]"), 16) });
      checkChip(m, `${theme} wrapped`, "review");
      if (m) {
        check(m.lines.length >= 2, `${theme}: the draft wraps (${m.lines.length} line boxes)`);
        const second = m.lines.find((r) => r.top >= m.line.bottom - 0.5);
        check(!!second && Math.abs(second.left - m.textStart) <= 1, `${theme}: line two starts at the text's left edge ${JSON.stringify({ second, start: m.textStart })}`);
      }
      check(page.errors.length === 0, `page errors: ${page.errors.join(" | ")}`);
    } finally { await page.close(); }
  });
} finally {
  await browser?.close();
  await server.close();
}

const count = (state) => results.filter((r) => r.state === state).length;
console.log(`\n${CAPTURE_ONLY ? "Capture only" : "Checked"}: ${count("pass")} ${CAPTURE_ONLY ? "captured" : "passed"}, ${count("fail")} failed, ${count("skip")} skipped. Captures: ${shots}`);
if (failures.length && !CAPTURE_ONLY) process.exitCode = 1;
