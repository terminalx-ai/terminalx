#!/usr/bin/env node
// The queue above the message box while the plan's usage limit lasts: its line says when the messages go out, and has
// two buttons beside it. Whole at 1280 and at 760 px, with the side panel and without it: the line never stands in a
// column of single words, nothing lies over the buttons, and nothing runs past the tray. Once under the limit's card,
// which names the time, and once without it, where the line is longer because it names the time itself.
//
//   pnpm build && node scripts/webkit/held-limit.mjs
//   WEBKIT_LAYOUT_SCREENSHOTS=/some/dir to keep the captures.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openConversation, serve } from "./harness.mjs";

const extra = (card) => `(() => {
  const answers = window.__PW_STUB__.answers;
  const at = new Date().toISOString();
  const until = new Date(); until.setHours(26, 10, 0, 0);
  const [session] = answers.list_sessions;
  const tab = { id: "t-prices", harness: "claude", title: "Round the prices", model: "", permissionMode: "default", status: "waiting", created: at, modified: at };
  answers.list_sessions = [{ ...session, id: "prices", title: "Round the prices", created: at, modified: at, archived: false, pinned: false, activeTab: tab.id, tabs: [tab] }];
  const entry = { sessionId: "prices", tabId: tab.id, dispatchId: "d1", status: "armed", resetsAtMs: until.getTime(), resumeAtMs: until.getTime(), armedAtMs: Date.now(), updatedAtMs: Date.now(),
    window: "five_hour", capped: false, attemptsUsed: 0, maxAttempts: 3, snoozeCount: 0, isSwarmWorker: false };
  answers.session_auto_resume_get = entry;
  answers.session_auto_resume_list = [entry];
  const items = ["Then add tests for the order list", "And update the change log"].map((text, i) => ({ id: "q" + i, text, images: [] }));
  const payloads = [
    { type: "user_message", text: "Make prices round the same way everywhere.", queued: false },
    { type: "turn_started" },
    { type: "assistant_text", text: "The cart and the invoice round differently. I start with the cart." },
    { type: "turn_completed", status: "error" },
    { type: "recovery", kind: "usage_limit" },
    ...(${card} ? [{ type: "rate_limited", status: "rejected", resetsAt: until.getTime(), window: "five_hour" }] : []),
    { type: "held_queue", queue: { items, paused: false, sending: null, next: null, error: null, waitsForLimit: { until: until.getTime() } } },
  ];
  answers.load_tab_events = () => payloads.map((payload, i) => ({ id: "e" + i, seq: i + 1, sessionId: "prices", tabId: tab.id, harness: "claude", ts: at, payload }));
})();`;

/** How the queue's header stands: its line, its buttons, and what lies over them. */
const header = (tray) => tray.evaluate((el) => {
  const line = el.querySelector('[data-testid="held-waits-for-limit"]');
  const words = document.createRange();
  words.selectNodeContents(line);
  const box = el.getBoundingClientRect();
  const texts = [...words.getClientRects()];
  const buttons = [...line.closest("div").parentElement.querySelectorAll("button")];
  const meets = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  const rects = buttons.map((button) => button.getBoundingClientRect());
  return {
    lines: new Set(texts.map((rect) => Math.round(rect.top))).size,
    cutOff: line.scrollWidth > line.clientWidth + 1 && getComputedStyle(line).overflow !== "visible",
    pastTheTray: [...texts, ...rects].some((rect) => rect.left < box.left || rect.right > box.right || rect.top < box.top || rect.bottom > box.bottom),
    overAButton: buttons.filter((_, i) => texts.some((text) => meets(text, rects[i])) || rects.some((other, j) => j !== i && meets(other, rects[i]))).map((button) => button.innerText || button.ariaLabel),
    notToBePressed: buttons.filter((button, i) => !button.contains(document.elementFromPoint((rects[i].left + rects[i].right) / 2, (rects[i].top + rects[i].bottom) / 2))).map((button) => button.innerText || button.ariaLabel),
    names: buttons.map((button) => button.innerText.trim() || button.ariaLabel),
  };
});

/** Once the queue holds still: the panel slides, and the chat takes the width that is left. */
const settled = (page) => page.waitForFunction(() => {
  const now = JSON.stringify([innerWidth, ...["[data-held-tray]", "[data-right-panel]"].map((one) => document.querySelector(one)?.getBoundingClientRect() ?? null)]);
  const last = window.__STILL__;
  if (last?.now !== now) window.__STILL__ = { now, since: performance.now() };
  return performance.now() - window.__STILL__.since >= 300;
});

const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await serve();
let browser;
try {
  browser = await launch();
  for (const card of [true, false]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1280, height: 800 }, { extra: extra(card), colorScheme: card ? "dark" : "light" });
    await openConversation(page, "Round the prices");
    const tray = page.getByRole("region", { name: "Held follow-ups" }).filter({ visible: true });
    const line = tray.getByTestId("held-waits-for-limit");
    await line.waitFor();
    // The time stands once: on the card where there is one, else here.
    assert.match(await line.innerText(), card ? /^Go out after the limit resets$/ : /^Go out at .*\d.*, when the limit resets$/);
    assert.equal(await page.getByTestId("usage-limit-reset").filter({ visible: true }).count(), card ? 1 : 0);
    const panel = page.locator("[data-right-panel]");
    for (const width of [1280, 760]) {
      await page.setViewportSize({ width, height: 800 });
      await settled(page);
      for (const beside of [false, true]) {
        if (await panel.isVisible() !== beside) await page.getByRole("button", { name: beside ? "Show panel" : "Hide panel", exact: true }).filter({ visible: true }).click();
        await panel.waitFor({ state: beside ? "visible" : "hidden" });
        await settled(page);
        const where = `${width} px, ${beside ? "with" : "without"} the side panel, ${card ? "under the limit's card" : "without the card"}`;
        const stands = await header(tray);
        if (shots) await page.screenshot({ path: join(shots, `held-limit-${card ? "card" : "alone"}-${width}-${beside ? "panel" : "wide"}.png`) });
        assert.deepEqual({ ...stands, lines: stands.lines <= 2 },
          { lines: true, cutOff: false, pastTheTray: false, overAButton: [], notToBePressed: [], names: ["Send now", "Hold", "Hide held follow-ups"] },
          `${where}: ${JSON.stringify(stands)}`);
        console.log(`ok   ${where}: ${stands.lines} ${stands.lines === 1 ? "line" : "lines"}`);
      }
    }
    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}
