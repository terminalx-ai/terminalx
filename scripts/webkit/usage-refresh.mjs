#!/usr/bin/env node
// #407: the usage timer, its Settings control and the popover's freshness line
// in a real WebKit, using only synthetic data and a controlled clock.
// pnpm build && node scripts/webkit/usage-refresh.mjs
// USAGE_REFRESH_SHOTS=docs/screenshots/issue-407 also saves rendered evidence.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { STATUS_BAR_SCRIPT, launch, serve } from "./harness.mjs";

const stub = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");
const shots = process.env.USAGE_REFRESH_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const MINUTE = 60_000;

function setup() {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false }));
  const { answers, emit } = window.__PW_STUB__;
  const hour = 60 * 60_000;
  const settings = { visible: true, usage: true, resources: false, percent: "used", usageMode: "detailed", usageRefreshMinutes: 1 };
  // `unchanged` (#729): Claude answers but replaces nothing, and the Codex button is inside its debounce.
  const fixture = { refreshes: [], patches: [], used: 12, failing: false, revision: 0, lastSuccess: null, retryAt: null, unchanged: null, codexSkip: null };
  const snapshot = () => {
    const now = Date.now();
    const updatedAt = (agent) => (agent === "codex" ? fixture.codexSuccess : fixture.unchanged?.claudeUpdated ?? fixture.lastSuccess) ?? now;
    const window_ = (agent, key, label, usedPercent, minutes, reset) => ({ agent, key, label, usedPercent, resetsAt: now + reset, windowMinutes: minutes, updatedAt: updatedAt(agent), stale: false });
    const unchanged = fixture.unchanged
      ? { lastUpdatedAt: fixture.unchanged.claudeUpdated, refused: fixture.unchanged.refused, liveRefused: fixture.unchanged.liveRefused }
      : {};
    return {
      revision: ++fixture.revision,
      // #772: unset is a runtime from before #772, which names none.
      ...(fixture.runtime ? { runtime: fixture.runtime } : {}),
      claudeAccount: "synthetic",
      claude: { retryAt: null, revalidateAt: null, error: null, lastSuccessAt: fixture.lastSuccess, ...unchanged },
      codexRefresh: { retryAt: fixture.retryAt, error: fixture.failing ? "read Codex rate limits: synthetic timeout" : null, lastSuccessAt: fixture.codexSuccess ?? fixture.lastSuccess, skipped: fixture.codexSkip },
      windows: [
        window_("claude", "five_hour", "5h", fixture.used, 300, 2 * hour),
        window_("claude", "seven_day", "7d", 41, 10_080, 100 * hour),
        window_("codex", "five_hour", "5h", 23, 300, 3 * hour),
      ],
    };
  };
  Object.assign(answers, {
    list_harnesses: [{ id: "claude", name: "Claude", available: true }, { id: "codex", name: "Codex", available: true }],
    status_bar_settings: () => ({ ...settings }),
    set_status_bar_settings: ({ patch }) => {
      fixture.patches.push(patch);
      fixture.patchedAt = Date.now();
      Object.assign(settings, patch);
      emit("status_bar_settings", { ...settings });
      return { ...settings };
    },
    status_usage_snapshot: snapshot,
    status_usage_refresh: ({ manual }) => {
      fixture.refreshes.push({ at: Date.now(), manual });
      if (fixture.unchanged) {
        fixture.lastSuccess = Date.now();
        if (manual) fixture.codexSkip = { at: Date.now(), reason: "recent", nextAt: fixture.codexSuccess + 5 * 60_000 };
        return snapshot();
      }
      fixture.codexSkip = null;
      fixture.used += 1;
      if (fixture.failing) fixture.retryAt = Date.now() + 4 * 60_000;
      else { fixture.retryAt = null; fixture.codexSuccess = Date.now(); }
      fixture.lastSuccess = Date.now();
      return snapshot();
    },
    status_resource_overview: { agentCount: 0, orphanCount: 0, rssBytes: null, pressure: null },
    "plugin:window|is_focused": false,
    "plugin:window|is_minimized": false,
  });
  fixture.snapshot = snapshot;
  window.__USAGE_FIXTURE__ = fixture;
}

const server = await serve();
const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => console.error(error.message));
  await page.clock.install({ time: new Date("2026-10-01T12:00:00Z") });
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1, localSession: true };\n${STATUS_BAR_SCRIPT}\n${stub}\n(${setup})();`);
  // First with the sidebar closed; the bar is the same with it open (below).
  await page.addInitScript(`localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}"), sidebarOpen: false }));`);
  await page.goto(server.url);
  const refreshes = () => page.evaluate(() => window.__USAGE_FIXTURE__.refreshes.length);
  const bar = page.locator("[data-status-bar]");
  await bar.locator('[data-usage-agent="claude"]').waitFor();
  await page.waitForFunction(() => window.__USAGE_FIXTURE__.refreshes.length === 1);
  // A window with no refresh in it is measured on the page's clock alone. The installed clock goes on in real time
  // between two calls, and on a loaded machine that time counted against the window's 1 s of slack. So the clock
  // stands still from half a minute after the window's start (`from`, page time: long before the next refresh is due,
  // and long after this call was made) until the window's end has been checked, and then goes on as before.
  const noRefreshUntil = async (from, until, expected, message) => {
    await page.clock.pauseAt(from + 30_000);
    try {
      await page.clock.fastForward(until - (from + 30_000));
      assert.equal(await refreshes(), expected, message);
    } finally {
      await page.clock.resume();
    }
  };
  const lastRefreshAt = () => page.evaluate(() => window.__USAGE_FIXTURE__.refreshes.at(-1).at);

  // Default interval: a refresh a minute with the popover closed and no input.
  for (let tick = 2; tick <= 4; tick += 1) {
    const from = await lastRefreshAt();
    await noRefreshUntil(from, from + MINUTE - 1_000, tick - 1, `no early refresh before tick ${tick}`);
    await page.clock.runFor(1_000);
    await page.waitForFunction((count) => window.__USAGE_FIXTURE__.refreshes.length === count, tick);
  }
  await bar.getByText("16% used", { exact: true }).waitFor();
  assert.ok((await page.evaluate(() => window.__USAGE_FIXTURE__.refreshes)).every((entry) => entry.manual === false));
  console.log("ok  default: usage in the bar follows a refresh every minute, popover closed");

  // The details say when each provider last answered, and that a paused one is last known.
  await page.evaluate(() => { window.__USAGE_FIXTURE__.failing = true; });
  await page.clock.runFor(MINUTE);
  await page.waitForFunction(() => window.__USAGE_FIXTURE__.refreshes.length === 5);
  await page.clock.runFor(2 * MINUTE);
  await bar.getByRole("button", { name: /Claude 5h/ }).click();
  const popover = page.locator("[data-usage-popover]");
  // The notice is a title and the error's cause on its own line (#584): "Codex refresh paused · retry in 4m" over "Synthetic timeout".
  await popover.getByRole("status").getByText(/^Codex refresh paused · retry in \dm$/).waitFor();
  await popover.getByRole("status").getByText("Synthetic timeout", { exact: true }).waitFor();
  await popover.getByRole("button", { name: /^Codex, / }).click();
  const detail = page.locator('[data-usage-detail="codex"]');
  const freshness = detail.locator("[data-usage-freshness]");
  await freshness.getByText("Last refreshed 3m ago", { exact: true }).waitFor();
  await freshness.getByText(/Refresh paused; retry in \dm\. Showing last known usage\./).waitFor();
  await detail.getByText("23% used", { exact: true }).waitFor();
  const fits = async (inner, outer, name) => {
    const [a, b] = [await inner.boundingBox(), await outer.boundingBox()];
    assert.ok(a.x >= b.x - 0.5 && a.x + a.width <= b.x + b.width + 0.5 && a.y >= b.y - 0.5 && a.y + a.height <= b.y + b.height + 0.5, `${name}: stays inside its container`);
    assert.ok(await inner.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name}: no clipped text`);
  };
  await fits(freshness, detail, "freshness line");
  await fits(popover.getByRole("status"), popover, "popover notice");
  const viewport = page.viewportSize();
  const box = await detail.boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, "detail panel is fully on screen");
  if (shots) await page.screenshot({ path: join(shots, "usage-detail-paused.png"), animations: "disabled" });

  // Recovery: the next answer clears the pause and the stale wording.
  await page.evaluate(() => { window.__USAGE_FIXTURE__.failing = false; });
  await popover.getByRole("button", { name: "Refresh usage", exact: true }).click();
  await freshness.getByText("Last refreshed just now", { exact: true }).waitFor();
  assert.equal(await freshness.getByText(/last known/).count(), 0);
  assert.equal(await popover.getByRole("status").count(), 0);
  assert.equal((await page.evaluate(() => window.__USAGE_FIXTURE__.refreshes.at(-1))).manual, true);
  if (shots) await page.screenshot({ path: join(shots, "usage-detail-fresh.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  console.log("ok  details: last refresh time, paused/last-known wording, and recovery");

  // #729: Claude answers and replaces nothing; Codex's button is inside its debounce.
  await page.evaluate(() => {
    const now = Date.now();
    window.__USAGE_FIXTURE__.unchanged = {
      claudeUpdated: now - 7 * 60 * 60_000,
      refused: [{ key: "seven_day", label: "7d", reason: "earlierWindow" }],
      liveRefused: { at: now - 3 * 60_000, reason: "launchMismatch" },
    };
  });
  const before = await refreshes();
  await bar.getByRole("button", { name: /Claude 5h/ }).click();
  await popover.getByRole("button", { name: "Refresh usage", exact: true }).click();
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, before + 1);
  const skipped = popover.locator('[data-usage-notice="info"]');
  await skipped.getByText(/^Codex was refreshed (just now|\dm ago)$/).waitFor();
  await skipped.getByText(/^Next refresh available in \dm$/).waitFor();
  await fits(skipped, popover, "debounced Codex notice");
  await popover.getByRole("button", { name: /^Claude, / }).click();
  const claudeFreshness = page.locator('[data-usage-detail="claude"] [data-usage-freshness]');
  await claudeFreshness.getByText("Last refreshed 7h ago", { exact: true }).waitFor();
  await claudeFreshness.getByText("Checked just now · no newer usage", { exact: true }).waitFor();
  await claudeFreshness.getByText("7d kept: the reply's reset time is earlier than the shown window's", { exact: true }).waitFor();
  await claudeFreshness.getByText(/^Live usage from a turn was refused 3m ago: its tab started under a different Claude account/).waitFor();
  await fits(claudeFreshness, page.locator('[data-usage-detail="claude"]'), "unchanged-refresh freshness lines");
  if (shots) await page.screenshot({ path: join(shots, "usage-detail-unchanged.png"), animations: "disabled" });
  await page.evaluate(() => { window.__USAGE_FIXTURE__.unchanged = null; });
  await page.keyboard.press("Escape");
  console.log("ok  #729: a check that changed nothing, a kept window, refused live usage, a debounced Codex press");

  // #772: the runtime is replaced with the window open. The one before had run
  // for days (a high revision) and predates #772 (it names no runtime); the one
  // that replaced it counts from 1 again, and what it says shows at once.
  const claudeSession = bar.locator('[data-usage-agent="claude"] [data-usage-window="5h"]');
  const sessionShows = (percent) => claudeSession.getByText(`${percent}% used`, { exact: true }).waitFor();
  let replaced = await refreshes();
  await page.evaluate(() => { window.__USAGE_FIXTURE__.revision = 5_000; });
  await page.clock.runFor(MINUTE);
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++replaced);
  await page.evaluate(() => Object.assign(window.__USAGE_FIXTURE__, { runtime: "replacement", revision: 0, used: 70 }));
  // The reattachment asks the new runtime, not the next tick.
  await page.evaluate(() => window.__PW_STUB__.emit("local_runtime_reattached", { generation: 2 }));
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++replaced);
  await sessionShows(71);
  // Its events and the timer's answers show too, though counted far below the old runtime's.
  await page.evaluate(() => { const fixture = window.__USAGE_FIXTURE__; fixture.used = 80; window.__PW_STUB__.emit("status_usage", fixture.snapshot()); });
  await sessionShows(80);
  await page.clock.runFor(MINUTE);
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++replaced);
  await sessionShows(81);
  assert.ok((await page.evaluate(() => window.__USAGE_FIXTURE__.revision)) < 5, "the replacement's revisions stayed below the old runtime's");
  // Within one runtime a late, older snapshot still never rolls the window back.
  await page.evaluate(() => {
    const late = window.__USAGE_FIXTURE__.snapshot();
    late.revision = 1;
    late.windows[0].usedPercent = 5;
    window.__PW_STUB__.emit("status_usage", late);
  });
  await page.clock.runFor(1_000);
  await sessionShows(81);
  assert.equal(await claudeSession.getByText("5% used", { exact: true }).count(), 0);
  console.log("ok  #772: a replacing runtime's reattachment, events and timer show though it counts from 1 again");

  // Opening the sidebar changes nothing here: the bar stays along the window's edge, with its details and its timer.
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await page.getByTestId("sidebar-footer").waitFor();
  await bar.getByText("81% used", { exact: true }).waitFor();
  const barBox = await bar.boundingBox();
  assert.ok(barBox.y + barBox.height >= 800 - 8 && barBox.x < 40 && barBox.width > 1200, `the bar runs along the window's bottom edge: ${JSON.stringify(barBox)}`);
  await bar.getByRole("button", { name: /Claude 5h/ }).click();
  await popover.getByRole("button", { name: /^Codex, / }).waitFor();
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached" });
  await page.clock.runFor(MINUTE);
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++replaced);
  await bar.getByText("82% used", { exact: true }).waitFor();
  console.log("ok  the status bar stays with the sidebar open: usage, its details and the timer");

  // Settings → Appearance (PRO-377): the control, laid out at a wide and a narrow window.
  await page.locator('[data-testid="sidebar-rail"]').getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  const group = page.getByRole("radiogroup", { name: "Refresh usage every" });
  await group.scrollIntoViewIfNeeded();
  assert.deepEqual(await group.getByRole("radio").allTextContents(), ["Off", "1 min", "2 min", "5 min", "15 min"]);
  assert.equal(await group.getByRole("radio", { name: "1 min", exact: true }).getAttribute("aria-checked"), "true");
  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 800 });
    await group.scrollIntoViewIfNeeded();
    const g = await group.boundingBox();
    assert.ok(g.x >= 0 && g.x + g.width <= width, `interval control fits a ${width}px window`);
    const label = await page.getByText("Refresh usage every", { exact: true }).boundingBox();
    assert.ok(label.x + label.width <= g.x || label.y + label.height <= g.y, `label and control do not overlap at ${width}px`);
    for (const radio of await group.getByRole("radio").all()) {
      assert.ok(await radio.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `option text is not clipped at ${width}px`);
    }
    if (shots) await page.screenshot({ path: join(shots, `settings-interval-${width}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Choosing a value saves it and re-times the one timer at once.
  let count = await refreshes();
  await page.clock.runFor(MINUTE);
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++count);
  await group.getByRole("radio", { name: "5 min", exact: true }).click();
  await page.waitForFunction(() => window.__USAGE_FIXTURE__.patches.at(-1)?.usageRefreshMinutes === 5);
  assert.equal(await group.getByRole("radio", { name: "5 min", exact: true }).getAttribute("aria-checked"), "true");
  const chosenAt = await page.evaluate(() => window.__USAGE_FIXTURE__.patchedAt);
  await noRefreshUntil(chosenAt, chosenAt + 4 * MINUTE - 1_000, count, "five minutes means no refresh in the first four");
  await page.clock.runFor(MINUTE + 1_000);
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++count);

  await group.getByRole("radio", { name: "Off", exact: true }).click();
  await page.waitForFunction(() => window.__USAGE_FIXTURE__.patches.at(-1)?.usageRefreshMinutes === 0);
  await page.clock.fastForward(30 * MINUTE);
  assert.equal(await refreshes(), count, "Off stops the timer");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction((n) => window.__USAGE_FIXTURE__.refreshes.length === n, ++count);

  // The choice is what a restart reads back.
  await group.getByRole("radio", { name: "2 min", exact: true }).click();
  await page.waitForFunction(() => window.__USAGE_FIXTURE__.patches.at(-1)?.usageRefreshMinutes === 2);
  assert.deepEqual(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("status_bar_settings").then((s) => s.usageRefreshMinutes)), 2);
  console.log("ok  settings: five choices, no overlap at 1280/760px, saved and applied without a restart");
  await page.close();
} finally {
  await browser.close();
  server.close();
}
