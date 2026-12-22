#!/usr/bin/env node
// PRO-397: the session composer's controls and its model picker, in the desktop's WebKit at 1440 wide,
// dark and light. The real Composer with the app's CSS:
//   - the row: `+` options menu and model chip at the left, circular Send button at the right;
//   - the `+` popover: tucked secondary controls (attach, slash, mention, AI editor, voice mode,
//     Autocorrect checkbox, Search history, Snippets, permissions chip, and context ring with its percentage);
//   - the AI Editor's own button after the permission dropdown;
//   - the open picker: Agent, Model and Effort rows, each opening a submenu beside it;
//   - a model picked mid-chat: confirmation and Undo;
//   - an agent that lists no models: the button keeps the session's model, the Model row says "None found"
//     in red, and the "No models from Codex" card stands beside the Model row;
//   - the `/` menu marks the typed query in the accent colour, and a picked command becomes a chip that
//     covers the `/command ` text (the draft keeps it), fits at 1440 and 480 wide, and Backspace removes it;
//   - `/swarm` shows the swarm's 14px bee in its row and its chip, and the agent group header shows the agent's logo;
// node scripts/webkit/composer-controls.mjs
// WEBKIT_LAYOUT_SCREENSHOTS=~/shots node scripts/webkit/composer-controls.mjs
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/app.css';
import { Composer } from '/src/components/chat/Composer.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { localAiEditor } from '/src/lib/aiEdit.ts';
const empty = new URLSearchParams(location.search).get('case') === 'empty';
const tab = empty
  ? { id: 'tab-empty', harness: 'codex', model: 'gpt-6.1-sol', effort: 'high', permissionMode: 'manual', status: 'idle', created: '', modified: '' }
  : { id: 'tab-chat', harness: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'manual', status: 'idle', created: '', modified: '' };
const noop = () => {};
window.__models = [];
const commandList = { commands: [{ name: 'review', description: 'Review a pull request', source: 'builtin' }, { name: 'deploy-check', description: 'Check a deploy', source: 'skill' }], note: null };
const commandSource = { key: 'controls', known: () => commandList, load: async () => commandList };
function App() {
  const [draft, setDraft] = useState('');
  const [shownTab, setShownTab] = useState(tab);
  return <TooltipProvider>
    <div className="flex h-dvh flex-col justify-end bg-background text-foreground">
      <Composer tab={shownTab} busy={false} hasConversation={!empty} draft={draft} onDraftChange={setDraft}
        files={{ key: 'repo', search: async () => [] }}
        commands={commandSource} allowSwarm
        contextUsed={12000} contextMax={100000}
        aiEditor={shownTab.harness === 'claude' ? localAiEditor('session', shownTab.id) : null}
        aiEditorUnavailable="The AI Editor works in Claude Code tabs for now"
        agentHandoff={empty ? { id: 'claude', name: 'Claude Code', run: noop } : { id: 'codex', name: 'Codex', run: noop }}
        onSend={noop} onStop={noop} onSetModel={(id) => { window.__models.push(id); setShownTab((current) => ({ ...current, requestedModel: id })); }} onSetEffort={noop} onSetMode={noop}/>
    </div>
  </TooltipProvider>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;

const claude = (id, label, isDefault = false) => ({ id, label, harness: "claude", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", acceptsImages: true, isDefault, upgrade: null, description: null });
// Claude Code lists its models; Codex answers with none.
const models = [claude("claude-opus-5-5", "Opus 5.5", true), claude("claude-sonnet-5-5", "Sonnet 5.5")];

const screenshots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

const server = await createCheckServer({
  logLevel: "error",
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId(id) { if (id === "/composer-controls.tsx") return "\0composer-controls.tsx"; },
    async load(id) {
      if (id === "\0composer-controls.tsx") return (await transformWithEsbuild(entry, "composer-controls.tsx", { loader: "tsx", jsx: "automatic" })).code;
    },
    configureServer(server) {
      server.middlewares.use("/controls-page", async (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(await server.transformIndexHtml("/controls-page", '<div id="root"></div><script type="module" src="/composer-controls.tsx"></script>'));
      });
    },
  }],
});

const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
const viewport = { left: 0, top: 0, right: 1440, bottom: 900 };
/** A design token's colour as the page computes it, to compare with what an element is drawn in. */
const token = (page, name) => page.evaluate((name) => {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}, name);

let browser;
try {
  await server.listen();
  const port = server.httpServer.address().port;
  browser = await launch();
  for (const scheme of ["dark", "light"]) {
    const open = async (which) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error));
      if (process.env.WEBKIT_DEBUG) page.on("console", (m) => console.error("console:", m.text()));
      await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8")}\n`
        + `window.__PW_STUB__.answers.list_models = ${JSON.stringify(models)};\n`
        + `document.addEventListener('DOMContentLoaded', () => { document.documentElement.setAttribute('data-theme', 'den'); document.documentElement.setAttribute('data-mode', ${JSON.stringify(scheme)}); });`);
      await page.goto(`http://127.0.0.1:${port}/controls-page?case=${which}`);
      await page.locator("[data-composer-box]").waitFor();
      await page.getByTestId("model-picker").waitFor();
      await page.evaluate(() => document.fonts.ready);
      return { page, errors };
    };
    // A menu fades in: the capture waits for it, so the card is shown as it settles, not half drawn.
    const shot = async (page, name) => {
      if (!screenshots) return;
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
      await page.screenshot({ path: `${screenshots}/composer-controls-${name}-${scheme}.png` });
    };

    // ── The composer row.
    {
      const { page, errors } = await open("chat");
      await page.getByTestId("model-picker").filter({ hasText: "Opus 5.5" }).waitFor();
      // A draft, so Send is live and takes the pointer.
      await page.locator("textarea").fill("Which device fails first?");
      const row = await page.evaluate(() => {
        const box = document.querySelector("[data-composer-box]").getBoundingClientRect().toJSON();
        const buttons = [...document.querySelector("[data-composer-toolbar]").querySelectorAll("button")].map((button) => {
          const r = button.getBoundingClientRect();
          return { name: button.getAttribute("data-testid") ?? button.getAttribute("aria-label"), text: button.textContent, rect: r.toJSON(), hit: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
        });
        return { box, buttons, options: !!document.querySelector('[aria-label="More options"]'), overflow: document.documentElement.scrollWidth - innerWidth };
      });
      const names = row.buttons.map((b) => b.name);
      const hasMic = names.includes("composer-mic-button");
      assert.deepEqual(
        names,
        hasMic
          ? ["composer-options-menu", "model-picker", "permission-mode", "ai-editor", "composer-mic-button", "Send"]
          : ["composer-options-menu", "model-picker", "permission-mode", "ai-editor", "Send"],
        `${scheme}: clean composer toolbar order ${JSON.stringify(names)}`,
      );
      assert.ok(!row.options, `${scheme}: no legacy More options menu`);
      const byName = Object.fromEntries(row.buttons.map((b) => [b.name, b]));
      const plusButton = byName["composer-options-menu"];
      const modelChip = byName["model-picker"];
      const modeButton = byName["permission-mode"];
      const sendButton = byName.Send;
      const aiButton = byName["ai-editor"];
      assert.equal(aiButton.name, "ai-editor", `${scheme}: AI Editor has its own button at full width`);
      assert.ok(modeButton.rect.right <= aiButton.rect.left + 0.5, `${scheme}: AI Editor sits after the permission dropdown`);
      assert.ok(Math.abs(aiButton.rect.width - 28) <= 1 && Math.abs(aiButton.rect.height - 28) <= 1, `${scheme}: AI Editor matches the toolbar's 28px icon buttons ${JSON.stringify(aiButton.rect)}`);
      assert.equal(modelChip.text, "Opus 5.5High", `${scheme}: model chip reads 'Opus 5.5 High'`);
      // One table of permission labels since 462cd49d2: the button says the mode as its menu does.
      assert.equal(modeButton.text, "Ask every time", `${scheme}: permission dropdown reads 'Ask every time' in composer toolbar`);
      const mid = (row.box.left + row.box.right) / 2;
      assert.ok(plusButton.rect.right <= modelChip.rect.left + 0.5 && modelChip.rect.right < mid, `${scheme}: + and model chip at the left`);
      if (hasMic) {
        const micButton = byName["composer-mic-button"];
        assert.ok(
          modeButton.rect.left > mid
            && aiButton.rect.right <= micButton.rect.left + 0.5
            && micButton.rect.right <= sendButton.rect.left + 0.5,
          `${scheme}: Permission dropdown, Mic, and circular Send buttons at the right`,
        );
      } else {
        assert.ok(
          modeButton.rect.left > mid && aiButton.rect.right <= sendButton.rect.left + 0.5,
          `${scheme}: Permission dropdown and circular Send button at the right`,
        );
      }
      assert.ok(row.buttons.every((b) => inside(b.rect, row.box) && b.rect.height >= 24 && b.hit), `${scheme}: every control inside the composer and clickable ${JSON.stringify(row.buttons)}`);
      assert.ok(row.buttons.every((a, i) => row.buttons.slice(i + 1).every((b) => !overlaps(a.rect, b.rect))), `${scheme}: no two controls overlap`);
      const centre = (b) => b.rect.top + b.rect.height / 2;
      assert.ok(row.buttons.every((b) => Math.abs(centre(b) - centre(modelChip)) <= 2), `${scheme}: one row`);
      assert.ok(row.overflow <= 1, `${scheme}: no sideways scroll`);
      await shot(page, "row");

      // ── The + popover exposes tucked secondary controls (attach, slash, mention, AI editor, voice, 12% context).
      await page.getByTestId("composer-options-menu").click();
      const plusPopover = page.getByTestId("composer-plus-popover");
      await plusPopover.waitFor();
      await plusPopover.getByText("12%", { exact: true }).waitFor();
      const popoverCheck = await plusPopover.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const context = el.querySelector('[aria-label="Context 12% used"]')?.textContent ?? null;
        const attach = !!el.querySelector('[data-testid="composer-overflow-attach"]');
        const slash = !!el.querySelector('[data-testid="composer-overflow-slash"]');
        const mention = !!el.querySelector('[data-testid="composer-overflow-mention"]');
        const aiEditor = !!el.querySelector('[data-testid="composer-overflow-ai-editor"]');
        const voice = !!el.querySelector('[data-testid="composer-option-voice-mode"]');
        const autocorrect = el.querySelector('[data-testid="composer-option-autocorrect"]')?.getAttribute("aria-checked") ?? null;
        const history = el.querySelector('[data-testid="composer-option-search-history"]')?.textContent ?? null;
        const snippets = el.querySelector('[data-testid="composer-option-add-snippet"], [data-testid="composer-option-create-snippet"]')?.textContent ?? null;
        const rows = [...el.querySelectorAll("button")].map((b) => { const q = b.getBoundingClientRect(); return { text: b.textContent, inside: q.left >= r.left - 0.5 && q.right <= r.right + 0.5, clipped: b.scrollWidth > b.clientWidth + 1 }; });
        return { rect: r.toJSON(), context, attach, slash, mention, aiEditor, voice, autocorrect, history, snippets, rows };
      });
      assert.ok(inside(popoverCheck.rect, viewport), `${scheme}: + popover fits in viewport`);
      assert.equal(popoverCheck.context, "12%", `${scheme}: context ring shows 12% inside + popover`);
      assert.ok(popoverCheck.attach && popoverCheck.slash && popoverCheck.mention && popoverCheck.aiEditor && popoverCheck.voice, `${scheme}: secondary controls present inside + popover ${JSON.stringify(popoverCheck)}`);
      assert.ok(popoverCheck.autocorrect === "true" || popoverCheck.autocorrect === "false", `${scheme}: Autocorrect checkbox in the + popover`);
      assert.ok(popoverCheck.history?.startsWith("Search history"), `${scheme}: Search history in the + popover`);
      assert.ok(/^(Snippets|Create snippet…)/.test(popoverCheck.snippets ?? ""), `${scheme}: Snippets always in the + popover`);
      assert.ok(popoverCheck.rows.every((row) => row.inside && !row.clipped), `${scheme}: + popover rows fit ${JSON.stringify(popoverCheck.rows)}`);
      // Toggling Autocorrect keeps the popover open and the row's height steady.
      const autocorrectRow = plusPopover.getByTestId("composer-option-autocorrect");
      const before = await autocorrectRow.boundingBox();
      const was = await autocorrectRow.getAttribute("aria-checked");
      await autocorrectRow.click();
      assert.equal(await autocorrectRow.getAttribute("aria-checked"), was === "true" ? "false" : "true", `${scheme}: Autocorrect toggles`);
      assert.deepEqual(await autocorrectRow.boundingBox(), before, `${scheme}: no layout shift on toggle`);
      await autocorrectRow.click();
      await shot(page, "plus-popover");
      await page.keyboard.press("Escape");
      await plusPopover.waitFor({ state: "detached" });

      // ── The open picker: 3-pane layout with Agent rail, Model list, and Effort pane inline.
      await page.getByTestId("model-picker").click();
      const menu = page.getByRole("menu").first();
      await menu.waitFor();
      assert.equal(await menu.getByTestId("model-picker-three-pane").count(), 1, `${scheme}: 3-pane layout rendered`);
      const agentRail = menu.getByTestId("model-picker-agent");
      const modelPane = menu.getByTestId("model-picker-model");
      const effortPane = menu.getByTestId("model-picker-effort");
      const [menuBox, railBox, modelBox, effortBox] = await Promise.all([
        menu.boundingBox(),
        agentRail.boundingBox(),
        modelPane.boundingBox(),
        effortPane.boundingBox(),
      ]);
      assert.ok(inside({ left: menuBox.x, top: menuBox.y, right: menuBox.x + menuBox.width, bottom: menuBox.y + menuBox.height }, viewport), `${scheme}: picker menu inside viewport ${JSON.stringify(menuBox)}`);
      assert.ok(railBox.x < modelBox.x && modelBox.x < effortBox.x, `${scheme}: panes laid out side by side ${JSON.stringify({ railBox, modelBox, effortBox })}`);
      assert.ok(!(await menu.textContent()).includes("prompt cache"), `${scheme}: no standing cache paragraph`);
      assert.deepEqual(await modelPane.getByRole("menuitemradio").allTextContents(), ["Opus 5.5", "Sonnet 5.5"], `${scheme}: models in the middle pane`);
      assert.ok((await effortPane.textContent()).includes("High"), `${scheme}: effort options in the right pane`);
      await shot(page, "picker");

      // ── A pick mid-chat asks first and switches nothing.
      await modelPane.getByRole("menuitemradio", { name: "Sonnet 5.5" }).click();
      const card = page.getByTestId("model-switch-confirm");
      await card.waitFor();
      await page.getByRole("menu").first().waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.__models), [], `${scheme}: nothing switched before the reader agrees`);
      const confirm = await card.evaluate((el) => {
        const r = el.getBoundingClientRect(); const box = document.querySelector("[data-composer-box]").getBoundingClientRect();
        const title = el.querySelector("#model-switch-title");
        const buttons = [...el.querySelectorAll("button")].map((b) => { const q = b.getBoundingClientRect(); return { text: b.textContent, inside: q.left >= r.left && q.right <= r.right && q.bottom <= r.bottom, hit: b.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2)) }; });
        return { text: el.textContent, color: getComputedStyle(el).color, background: getComputedStyle(el).backgroundColor, rect: r.toJSON(), box: box.toJSON(), title: title.textContent, buttons };
      });
      assert.equal(confirm.title, "Mid-chat model change", `${scheme}: card title`);
      assert.ok(confirm.text.includes("Switching to Sonnet 5.5 mid-chat rebuilds the prompt cache."), `${scheme}: card body`);
      assert.deepEqual(confirm.buttons.map((b) => b.text), ["Cancel", "Switch model"], `${scheme}: card buttons`);
      assert.ok(confirm.buttons.every((b) => b.inside && b.hit), `${scheme}: card buttons inside and clickable`);
      assert.ok(confirm.rect.bottom <= confirm.box.top + 0.5 && confirm.rect.left >= confirm.box.left - 0.5 && confirm.rect.right <= confirm.box.right + 0.5, `${scheme}: card sits above the composer, as wide as it`);
      assert.equal(confirm.color, await token(page, "--warning"), `${scheme}: amber card`);
      await shot(page, "confirm");
      await card.getByRole("button", { name: "Switch model" }).click();
      const notice = page.getByTestId("model-switch-notice");
      await notice.waitFor();
      assert.equal(await notice.textContent(), "Switch requested for Sonnet 5.5·Undo", `${scheme}: notice`);
      assert.deepEqual(await page.evaluate(() => window.__models), ["claude-sonnet-5-5"], `${scheme}: switched once agreed`);
      const noticeBox = await notice.boundingBox();
      assert.ok(noticeBox.y + noticeBox.height <= 900, `${scheme}: notice on screen`);
      await shot(page, "switching");
      await notice.getByRole("button", { name: "Undo" }).click();
      await notice.waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.__models), ["claude-sonnet-5-5", "claude-opus-5-5"], `${scheme}: Undo goes back`);
      assert.deepEqual(errors, [], `${scheme}: no page errors`);
      await page.close();
    }

    // ── The / menu marks the query; a picked command becomes a chip over its own text.
    {
      const { page, errors } = await open("chat");
      const box = page.locator("textarea");
      await box.fill("/rev");
      const option = page.getByRole("option", { name: /\/review/ });
      await option.waitFor();
      const mark = await option.evaluate((el) => {
        const m = el.querySelector("mark[data-picker-match]");
        return m && { text: m.textContent, color: getComputedStyle(m).color, background: getComputedStyle(m).backgroundColor };
      });
      assert.equal(mark?.text, "rev", `${scheme}: the typed query is marked in the label`);
      assert.equal(mark.color, await token(page, "--accent"), `${scheme}: the mark uses the accent colour`);
      assert.equal(mark.background, "rgba(0, 0, 0, 0)", `${scheme}: the mark adds no background`);
      await shot(page, "slash-highlight");
      await option.click();
      const chip = page.getByTestId("composer-command-chip");
      await chip.waitFor();
      assert.equal(await box.inputValue(), "/review ", `${scheme}: the draft keeps the exact command text`);
      await box.press("End");
      await page.keyboard.type("the open PR");
      for (const width of [1440, 480]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(50);
        const geo = await chip.evaluate((el) => {
          const area = document.querySelector("textarea");
          const a = area.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(area);
          const composer = document.querySelector("[data-composer-box]").getBoundingClientRect();
          return {
            chip: r.toJSON(), area: a.toJSON(), composer: composer.toJSON(),
            padLeft: parseFloat(style.paddingLeft), indent: parseFloat(style.textIndent),
            background: getComputedStyle(el).backgroundColor, text: el.textContent,
            composerBackground: getComputedStyle(document.querySelector("[data-composer-box]")).backgroundColor,
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        });
        assert.equal(geo.text, "review", `${scheme} ${width}: chip names the command`);
        assert.ok(Math.abs(geo.chip.left - (geo.area.left + geo.padLeft)) <= 1, `${scheme} ${width}: chip starts where the text does ${JSON.stringify(geo)}`);
        assert.ok(inside(geo.chip, geo.area) && inside(geo.chip, geo.composer), `${scheme} ${width}: chip inside the input ${JSON.stringify(geo)}`);
        assert.ok(geo.indent > 0 && geo.indent <= geo.chip.width, `${scheme} ${width}: typed text starts after the chip ${JSON.stringify(geo)}`);
        assert.equal(geo.background, geo.composerBackground, `${scheme} ${width}: chip backdrop matches the composer, hiding the command text`);
        assert.ok(geo.overflow <= 1, `${scheme} ${width}: no sideways scroll`);
        await shot(page, `command-chip-${width}`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await box.evaluate((el) => el.setSelectionRange(8, 8));
      await box.press("Backspace");
      await chip.waitFor({ state: "detached" });
      assert.equal(await box.inputValue(), "the open PR", `${scheme}: Backspace after the chip removes the command`);
      assert.deepEqual(errors, [], `${scheme}: no page errors`);
      await page.close();
    }

    // ── /swarm shows the swarm's bee in the / menu and in its chip; the agent group shows its logo.
    {
      const { page, errors } = await open("chat");
      const box = page.locator("textarea");
      await box.fill("/");
      const swarmRow = page.getByRole("option", { name: /\/swarm/ });
      await swarmRow.waitFor();
      const rows = await page.evaluate(() => {
        const opts = [...document.querySelectorAll('[role="option"]')];
        const row = (label) => opts.find((o) => o.textContent.startsWith(label));
        const height = (el) => el.getBoundingClientRect().height;
        const bee = row("/swarm").querySelector('[data-testid="slash-icon-swarm-bee"]');
        const header = document.querySelector('[data-picker-group="Claude Code"]');
        const plainHeader = document.querySelector('[data-picker-group="Skills"]');
        const logo = header?.querySelector('svg[data-agent-id="claude"]');
        return {
          bee: bee && { w: bee.getBoundingClientRect().width, h: bee.getBoundingClientRect().height, svg: !!bee.querySelector("svg rect") },
          swarmHeight: height(row("/swarm")), reviewHeight: height(row("/review")),
          others: opts.filter((o) => !o.textContent.startsWith("/swarm")).some((o) => o.querySelector('[data-testid="slash-icon-swarm-bee"]')),
          logo: logo && { w: logo.getBoundingClientRect().width, h: logo.getBoundingClientRect().height },
          headerHeight: header && height(header), plainHeaderHeight: plainHeader && height(plainHeader),
          headerText: header?.textContent,
        };
      });
      assert.deepEqual(rows.bee, { w: 14, h: 14, svg: true }, `${scheme}: /swarm row shows the 14px bee ${JSON.stringify(rows)}`);
      assert.equal(rows.swarmHeight, rows.reviewHeight, `${scheme}: the bee keeps the row height ${JSON.stringify(rows)}`);
      assert.ok(!rows.others, `${scheme}: other rows keep their own icons`);
      assert.deepEqual(rows.logo, { w: 12, h: 12 }, `${scheme}: the agent group header shows the agent's logo ${JSON.stringify(rows)}`);
      assert.equal(rows.headerText, "Claude Code", `${scheme}: header label unchanged`);
      assert.equal(rows.headerHeight, rows.plainHeaderHeight, `${scheme}: the logo keeps the header height ${JSON.stringify(rows)}`);
      await shot(page, "slash-swarm-bee");
      await swarmRow.click();
      const chip = page.getByTestId("composer-command-chip");
      await chip.waitFor();
      assert.equal(await box.inputValue(), "/swarm ", `${scheme}: picking /swarm inserts it`);
      const chipBee = await chip.evaluate((el) => {
        const bee = el.querySelector('[data-testid="slash-icon-swarm-bee"]');
        return bee && { w: bee.getBoundingClientRect().width, h: bee.getBoundingClientRect().height, text: el.textContent };
      });
      assert.deepEqual(chipBee, { w: 14, h: 14, text: "swarm" }, `${scheme}: the /swarm chip shows the bee`);
      await shot(page, "swarm-chip");
      assert.deepEqual(errors, [], `${scheme}: no page errors`);
      await page.close();
    }

    // ── No models from Codex.
    {
      const { page, errors } = await open("empty");
      const button = page.getByTestId("model-picker");
      await button.waitFor();
      assert.equal(await button.textContent(), "GPT-6.1 SolHigh", `${scheme}: the button keeps the session's model`);
      await button.click();
      const menu = page.getByRole("menu").first();
      await menu.waitFor();
      const value = menu.getByTestId("model-picker-model-value");
      await page.waitForFunction(() => document.querySelector('[data-testid="model-picker-model-value"]')?.textContent === "None found");
      assert.equal(await value.evaluate((el) => getComputedStyle(el).color), await token(page, "--destructive"), `${scheme}: None found in red`);
      assert.ok(!(await button.textContent()).includes("None found"), `${scheme}: never on the button`);
      const card = menu.getByTestId("model-picker-empty");
      await card.waitFor();
      const layout = await card.evaluate((el) => {
        const r = el.closest('[data-testid="model-picker-model"]').getBoundingClientRect();
        const top = document.querySelector('[role="menu"]').getBoundingClientRect();
        const title = [...el.querySelectorAll("p")].find((p) => p.textContent === "No models from Codex");
        const items = [...el.querySelectorAll('[role="menuitem"]')].map((item) => { const q = item.getBoundingClientRect(); return { text: item.textContent, inside: q.left >= r.left && q.right <= r.right, hit: item.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2)) }; });
        return { card: r.toJSON(), top: top.toJSON(), titleSize: title && getComputedStyle(title).fontSize, text: el.textContent, items, icon: !!el.querySelector("svg") };
      });
      assert.equal(layout.titleSize, "14px", `${scheme}: 14px title`);
      assert.ok(layout.icon, `${scheme}: the card has its icon`);
      assert.ok(layout.text.includes("Codex answered with an empty model list. Its ChatGPT sign-in may have expired"), `${scheme}: explanation`);
      assert.deepEqual(layout.items.map((i) => i.text), ["Open Settings › Agents", "Retry"], `${scheme}: card buttons`);
      assert.ok(layout.items.every((i) => i.inside && i.hit), `${scheme}: card buttons inside and clickable`);
      assert.ok(layout.text.includes("Claude Code models still work."), `${scheme}: footer note`);
      assert.ok(inside(layout.card, viewport) && inside(layout.top, viewport), `${scheme}: the empty card fits inside the 3-pane picker ${JSON.stringify(layout)}`);
      await shot(page, "no-models");
      assert.deepEqual(errors, [], `${scheme}: no page errors`);
      await page.close();
    }

    console.log(`ok 1440px ${scheme}: composer row, picker rows and submenu, mid-chat confirm and Undo, slash highlight and command chip, swarm bee and agent group logo, no-models card`);
  }
} finally {
  await browser?.close();
  await server.close();
}
