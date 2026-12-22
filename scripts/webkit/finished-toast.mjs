#!/usr/bin/env node
// In WebKit: a completed turn marks the session unread in the left sidebar without raising a bottom-right
// toast while focused, whereas a waiting turn anchors its notice in the bottom-right stack above
// the status bar at the common window widths.
//   pnpm build && node scripts/webkit/finished-toast.mjs
//   WEBKIT_LAYOUT_SCREENSHOTS=/path/to/shots node scripts/webkit/finished-toast.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launch, open, openConversation, serve } from "./harness.mjs";

// The session being read: two finished turns, so the last one's footer sits just above the composer. The other
// session's turn is the one that ends.
const fixture = `
  const backend = window.__PW_STUB__;
  const now = Date.now();
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const tab = (id, title, status) => ({ id, harness: "claude", title, model: "claude-opus-5-5", permissionMode: "default", status, created: at(30), modified: at(1) });
  const session = (id, title, t) => ({ id, projectPath: "/repos/p0", cwd: "/repos/p0", branch: id, worktreeRemoved: false, title, created: at(30), modified: at(1), archived: false, pinned: false, activeTab: t.id, tabs: [t] });
  backend.answers.list_sessions = [session("ft-read", "Fix duplicate permission cards", tab("ft-read-t", "Fix duplicate permission cards", "completed")), session("ft-other", "Tidy the release notes", tab("ft-other-t", "Tidy the release notes", "idle"))];
  backend.answers.list_harnesses = [{ id: "claude", name: "Claude Code", available: true }];
  let seq = 0;
  const event = (tabId, minutesAgo, payload, extra = {}) => ({ id: "e" + (++seq), seq, sessionId: "ft-read", tabId, harness: "claude", ts: at(minutesAgo), payload, ...extra });
  const usage = { inputTokens: 66, outputTokens: 1058, cacheReadTokens: 96065, cacheWriteTokens: 36895, costUsd: 0.38, model: "claude-opus-5-5", effort: "high", fast: false, contextUsed: 312000, contextMax: 1000000 };
  backend.answers.load_tab_events = ({ tabId }) => tabId !== "ft-read-t" ? [] : [
    event(tabId, 12, { type: "user_message", text: "Permission cards show up twice. Dedupe them by tool_use_id and add a regression test.", queued: false }, { messageTs: at(12) }),
    event(tabId, 12, { type: "turn_started" }),
    event(tabId, 11, { type: "assistant_text", text: "Done. Permission cards are now keyed by tool_use_id, so the hook frame and the transcript line collapse into one card." }, { messageTs: at(11) }),
    event(tabId, 11, { type: "turn_completed", status: "ok", durationMs: 72000, usage, authFailed: false }),
    event(tabId, 3, { type: "user_message", text: "Commit it and open a PR.", queued: false }, { messageTs: at(3) }),
    event(tabId, 3, { type: "turn_started" }),
    event(tabId, 2, { type: "assistant_text", text: "Committed and opened a PR against main with the Summary, Test plan and Risk sections filled in." }, { messageTs: at(2) }),
    event(tabId, 2, { type: "turn_completed", status: "ok", durationMs: 38000, usage, authFailed: false }),
  ];
`;
const painted = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });

const server = await serve();
let browser;
try {
  browser = await launch();
  for (const width of [1280, 1440, 1728]) {
    for (const colorScheme of ["dark", "light"]) {
      const label = `${width}px ${colorScheme}`;
      const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width, height: 900 }, { extra: fixture, colorScheme });
      page.setDefaultTimeout(10_000);
      await openConversation(page, "Fix duplicate permission cards");
      await page.getByTestId("turn-footer").first().waitFor();
      const composer = page.locator('[role="tabpanel"]:not([aria-hidden="true"]) [data-composer-box]');
      await composer.waitFor();
      // Another session's turn ends while the reader is here. The backend says the tab's new status in the event
      // and in every list of sessions it gives from then on, as the real one does: the window's focus below makes
      // the app read that list again, and a list that still said "idle" put the tab back to idle before the turn
      // ended whenever the read landed first, so nothing was seen to finish (on a loaded runner; with 300 ms
      // between the two events it failed every time).
      const turn = (status) => page.evaluate((status) => {
        const backend = window.__PW_STUB__;
        backend.answers.list_sessions.find((session) => session.id === "ft-other").tabs[0].status = status;
        backend.emit("tab_status", { sessionId: "ft-other", tabId: "ft-other-t", status });
      }, status);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const otherRow = page.locator('[data-row-sessions~="ft-other"]');
      await otherRow.waitFor();
      // Unread is a dot beside the title, read out with the row's description; the title keeps its weight, so that it is
      // not cut anew (da39b8994, #2045).
      const unread = otherRow.locator("[data-row-unread]");
      const weight = () => otherRow.getByText("Tidy the release notes", { exact: true }).first().evaluate((element) => Number(getComputedStyle(element).fontWeight));
      assert.equal(await unread.count(), 0, `${label}: idle session is not unread yet`);
      assert.equal(await otherRow.getByTestId("row-unread-dot").count(), 0, `${label}: idle session has no unread dot yet`);
      const readWeight = await weight();
      await turn("in_progress");
      // The turn is seen running before it ends: "completed" is said of a turn that was in progress.
      await painted(page);
      await turn("completed");
      await unread.waitFor({ state: "attached" });
      assert.equal(await otherRow.getByTestId("row-unread-dot").filter({ visible: true }).count(), 1, `${label}: the unread session has its dot`);
      assert.equal(await weight(), readWeight, `${label}: the unread session's title keeps its weight`);
      await painted(page);
      assert.equal(
        await page.locator('[data-notice-column] [role="status"]').count(),
        0,
        `${label}: completed turn shows no bottom-right toast while focused`,
      );
      // A waiting turn on another session still raises its bottom-right toast cleanly above the status bar.
      await turn("in_progress");
      await painted(page);
      await turn("waiting");
      const notice = page.locator('[data-notice-column] [role="status"]').filter({ hasText: /needs attention/ });
      await notice.first().waitFor();
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
      await painted(page);
      const layout = await page.evaluate(() => {
        const box = (el) => el.getBoundingClientRect();
        const cardEl = [...document.querySelectorAll('[data-notice-column="bottom"] [role="status"]')].find((el) => /needs attention/.test(el.textContent));
        const card = box(cardEl);
        const statusBarEl = document.querySelector("[data-status-bar]");
        const statusBar = statusBarEl ? box(statusBarEl) : null;
        return {
          card: card.toJSON(),
          statusBar: statusBar?.toJSON() ?? null,
          inBottomColumn: Boolean(cardEl?.closest('[data-notice-column="bottom"]')),
          inside: card.left >= 0 && card.top >= 0 && card.right <= innerWidth && card.bottom <= innerHeight,
          aboveStatusBar: !statusBar || card.bottom <= statusBar.top,
          bottomRight: card.top > innerHeight / 2 && innerWidth - card.right <= 24 && innerHeight - card.bottom >= 28 && innerHeight - card.bottom <= 40,
        };
      });
      if (shots) await page.screenshot({ path: `${shots}/finished-toast-${width}-${colorScheme}.png` });
      assert.ok(layout.inBottomColumn, `${label}: notice inside the bottom-right notice column ${JSON.stringify(layout)}`);
      assert.ok(layout.inside, `${label}: notice inside the window ${JSON.stringify(layout)}`);
      assert.ok(layout.aboveStatusBar, `${label}: notice clears the bottom status bar ${JSON.stringify(layout)}`);
      assert.ok(layout.bottomRight, `${label}: notice anchored bottom-right above status bar ${JSON.stringify(layout)}`);
      console.log(`ok ${label}: completed stayed quiet with sidebar dot; waiting notice at bottom-right ${Math.round(layout.card.left)},${Math.round(layout.card.top)}`);
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}
