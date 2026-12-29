#!/usr/bin/env node
// PRO-169: real sidebar DOM and dnd-kit pointer/keyboard sensors in WebKit.
// pnpm build && node scripts/webkit/sidebar-order.mjs
import assert from "node:assert/strict";
import { launch, open, serve, sidebar } from "./harness.mjs";

const server = await serve();
const browser = await launch();
const fixture = { cloud: false, localProjects: 2, localSessions: 6 };
const extra = `localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarLayout: "simple", animations: false }));`;
// dnd-kit drops on the row it last found under the pointer, found in a render after a move, and says so in its live
// region. Released one frame after the last move, a busy runner had not drawn that render yet and the drop went to the
// row the pointer had left: Chat 5 never led (Linux run 45414573818, sidebar-order.mjs:95). So it lets go once dnd-kit
// says `over`, the words it uses for the target, as a person lets go once the row is marked.
const drag = async (page, from, to, over) => {
  const start = await from.boundingBox();
  const end = await to.boundingBox();
  assert.ok(start && end);
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + 8, { steps: 2 });
  await page.waitForFunction((element) => element.getAttribute("aria-pressed") === "true", await from.elementHandle());
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 20 });
  await page.locator('[id^="DndLiveRegion-"]').getByText(over, { exact: true }).waitFor();
  await page.mouse.up();
  // dnd-kit retains its document click guard for 50 ms after pointer release.
  // Let it detach before the next interaction so a fast CI click is not swallowed.
  await page.waitForTimeout(100);
};
// View → Sort by → Manual Order / Last response toggles custom order on and off.
const setSort = async (page, label) => {
  await page.getByTestId("sidebar-filter").click();
  await page.getByRole("menuitem", { name: /^Sort by/ }).hover();
  await page.getByRole("menuitemradio", { name: label, exact: true }).click();
};
// Space on a handle picks it up, and the arrows and Space that follow go to dnd-kit's KeyboardSensor, which adds its
// keydown listener in a setTimeout of its own (KeyboardSensor.attach, @dnd-kit/core 6.3.1 core.esm.js:1158). A key
// sent before that timer has run reaches no sensor and is lost: the move is never made, the drop lands where the row
// started. So after the pickup is announced this waits for one timer set now: timers of the same delay run in the
// order they were set (HTML's timer initialisation steps), so when it runs the sensor's has run and is listening.
const pickedUp = async (page, announcement) => {
  await page.getByRole("status").filter({ hasText: announcement }).waitFor();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
};
const projectNames = (page) => page.locator('[data-testid="conversation-list"] [role="group"][aria-label^="local-"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
const rows = (page, name) => page.getByRole("group", { name, exact: true }).locator("[data-row-sessions]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-row-sessions")));
try {
  const page = await open(browser, server.url, fixture, { width: 1100, height: 900 }, { extra });
  await sidebar(page);
  await setSort(page, "Manual order");
  const first = page.getByRole("group", { name: "local-0", exact: true });
  await drag(page, first.getByRole("button", { name: "Reorder topic/4", exact: true }), first.getByRole("button", { name: "Reorder topic/0", exact: true }), "Moved topic/4. Position 1 of 3.");
  await page.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.sessions[0] === "many-s4");
  const sessionOrder = await rows(page, "local-0");
  assert.deepEqual(sessionOrder, ["many-s4", "many-s0", "many-s2"]);
  await drag(page, page.getByRole("button", { name: "Reorder local-1", exact: true }), page.getByRole("button", { name: "Reorder local-0", exact: true }), "Moved local-1. Position 1 of 2.");
  await page.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.projects[0] === "/repos/p1");
  assert.deepEqual(await projectNames(page), ["local-1", "local-0"]);
  await setSort(page, "Last response");
  assert.deepEqual(await rows(page, "local-0"), ["many-s0", "many-s2", "many-s4"]);
  await setSort(page, "Manual order");
  assert.deepEqual(await rows(page, "local-0"), sessionOrder);

  // Another window's event, followed by a fresh page reading the persisted snapshot.
  const saved = await page.evaluate(() => window.__PW_STUB__.answers.sidebar_order);
  const restart = await open(browser, server.url, fixture, { width: 1100, height: 900 }, { extra: `${extra}\nwindow.__PW_STUB__.answers.sidebar_order = ${JSON.stringify(saved)};` });
  await sidebar(restart);
  await restart.getByRole("button", { name: "Reorder local-1", exact: true }).waitFor();
  assert.deepEqual(await projectNames(restart), ["local-1", "local-0"]);
  assert.deepEqual(await rows(restart, "local-0"), sessionOrder);
  await restart.evaluate((saved) => window.__PW_STUB__.emit("sidebar_order_changed", { ...saved, projects: ["/repos/p0", "/repos/p1"], revision: saved.revision + 1 }), saved);
  await restart.waitForFunction(() => document.querySelector('[data-testid="conversation-list"] [role="group"]')?.getAttribute("aria-label") === "local-0");

  await restart.close();

  // The real keyboard flow and live-region content, including cancellation.
  const handle = page.getByRole("button", { name: "Reorder local-1", exact: true });
  await handle.focus();
  await page.keyboard.press("Space");
  await pickedUp(page, "Picked up local-1. Position 1 of 2.");
  await page.keyboard.press("ArrowDown");
  await page.getByRole("status").filter({ hasText: "Moved local-1. Position 2 of 2." }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await projectNames(page), ["local-1", "local-0"]);
  // Picked up again after the cancel: the same announcements, and this time Space drops it.
  await page.keyboard.press("Space");
  await pickedUp(page, "Picked up local-1. Position 1 of 2.");
  await page.keyboard.press("ArrowDown");
  await page.getByRole("status").filter({ hasText: "Moved local-1. Position 2 of 2." }).waitFor();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.projects[0] === "/repos/p0");
  assert.deepEqual(await projectNames(page), ["local-0", "local-1"]);
  await page.getByRole("status").filter({ hasText: "Dropped local-1. Position 2 of 2." }).waitFor();
  await page.close();
  // The flat sidebar shares the persisted session order, and a new session leads.
  const flat = await open(browser, server.url, fixture, { width: 1100, height: 900 }, { extra: `localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarLayout: "list", animations: false }));
    window.__PW_STUB__.answers.sidebar_order = { custom: true, sessions: ["many-s4", "many-s0", "many-s2", "many-s1", "many-s3", "many-s5"], projects: [], revision: 1 };` });
  await sidebar(flat);
  await drag(flat, flat.getByRole("button", { name: "Reorder Chat 5", exact: true }), flat.getByRole("button", { name: "Reorder Chat 4", exact: true }), "Moved Chat 5. Position 1 of 6.");
  await flat.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.sessions[0] === "many-s5");
  await flat.evaluate(() => {
    const source = window.__PW_STUB__.answers.list_sessions[0];
    window.__PW_STUB__.emit("session_created", { ...source, id: "fresh", created: new Date().toISOString(), title: "Fresh", tabs: [{ ...source.tabs[0], id: "fresh-tab", title: "Fresh" }], activeTab: "fresh-tab" });
  });
  await flat.waitForFunction(() => document.querySelector('[data-testid="conversation-list"] [data-row-sessions]')?.getAttribute("data-row-sessions") === "fresh");
  // Archived rows use the same preference, within their own sortable scope inside the dedicated Archived sub-view.
  await flat.evaluate(() => {
    for (const id of ["many-s3", "many-s5"]) {
      const session = window.__PW_STUB__.answers.list_sessions.find((entry) => entry.id === id);
      window.__PW_STUB__.emit("session_updated", { ...session, archived: true });
    }
  });
  await flat.getByTestId("sidebar-archived-entry").waitFor();
  assert.equal((await flat.getByTestId("sidebar-archived-count").textContent())?.trim(), "2");
  await flat.getByTestId("sidebar-filter").click();
  await flat.getByRole("menuitemcheckbox", { name: "Archived only" }).click();
  const archive = flat.getByTestId("sidebar-archived-view");
  await archive.waitFor();
  await drag(flat, archive.getByRole("button", { name: "Reorder Chat 3", exact: true }), archive.getByRole("button", { name: "Reorder Chat 5", exact: true }), "Moved Chat 3. Position 1 of 2.");
  await flat.waitForFunction(() => document.querySelector('[data-testid="sidebar-archived-view"] [data-row-sessions]')?.getAttribute("data-row-sessions") === "many-s3");
  await flat.close();
  // A visible status group is its own drag scope: crossing its boundary cancels,
  // while same-status pointer and keyboard moves only write that group's IDs.
  const status = await open(browser, server.url, fixture, { width: 1100, height: 900 }, { extra: `
    localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarLayout: "status", animations: false }));
    const stub = window.__PW_STUB__;
    stub.answers.list_sessions.forEach((session, i) => { session.tabs[0].status = i % 2 ? "idle" : "waiting"; });
    stub.answers.sidebar_order = { custom: true, sessions: stub.answers.list_sessions.map((session) => session.id), projects: [], revision: 1 };
    window.__PW_ORDER_WRITES__ = [];
    const saveOrder = stub.answers.set_sidebar_order;
    stub.answers.set_sidebar_order = (args) => { window.__PW_ORDER_WRITES__.push(args.patch); return saveOrder(args); };
  ` });
  await sidebar(status);
  const needs = status.locator('[data-status-group="needs_attention"]');
  const idle = status.locator('[data-status-group="idle"]');
  const statusRows = (group) => group.locator("[data-row-sessions]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-row-sessions")));
  await needs.getByRole("button", { name: "Needs attention 3", exact: true }).waitFor();
  assert.deepEqual(await statusRows(needs), ["many-s0", "many-s2", "many-s4"]);
  await drag(status, needs.getByRole("button", { name: "Reorder Chat 0", exact: true }), idle.getByRole("button", { name: "Reorder Chat 5", exact: true }), "Outside the list. Drop to cancel.");
  assert.deepEqual(await status.evaluate(() => window.__PW_ORDER_WRITES__), []);
  assert.deepEqual(await statusRows(needs), ["many-s0", "many-s2", "many-s4"]);
  await status.getByRole("status").filter({ hasText: "Cancelled. Chat 0. Position 1 of 3." }).waitFor();
  await drag(status, needs.getByRole("button", { name: "Reorder Chat 4", exact: true }), needs.getByRole("button", { name: "Reorder Chat 0", exact: true }), "Moved Chat 4. Position 1 of 3.");
  await status.waitForFunction(() => window.__PW_ORDER_WRITES__.length === 1);
  assert.deepEqual(await status.evaluate(() => window.__PW_ORDER_WRITES__[0]), { sessions: ["many-s4", "many-s0", "many-s2"] });
  assert.deepEqual(await statusRows(idle), ["many-s1", "many-s3", "many-s5"]);
  const statusHandle = needs.getByRole("button", { name: "Reorder Chat 0", exact: true });
  await statusHandle.focus();
  await status.keyboard.press("Space");
  await pickedUp(status, "Picked up Chat 0. Position 2 of 3.");
  await status.keyboard.press("ArrowDown");
  await status.keyboard.press("ArrowDown"); // Cannot move into the following Idle group.
  await status.keyboard.press("Space");
  await status.waitForFunction(() => window.__PW_ORDER_WRITES__.length === 2);
  assert.deepEqual(await status.evaluate(() => window.__PW_ORDER_WRITES__[1]), { sessions: ["many-s4", "many-s2", "many-s0"] });
  await needs.getByRole("button", { name: "Needs attention 3", exact: true }).click();
  await status.evaluate(() => {
    const session = window.__PW_STUB__.answers.list_sessions.find((entry) => entry.id === "many-s0");
    window.__PW_STUB__.emit("session_updated", { ...session, tabs: session.tabs.map((tab) => ({ ...tab, status: "idle" })) });
  });
  await needs.getByRole("button", { name: "Needs attention 2", exact: true }).waitFor();
  await idle.getByRole("button", { name: "Idle 4", exact: true }).waitFor();
  assert.equal(await needs.getByRole("button", { name: "Needs attention 2", exact: true }).getAttribute("aria-expanded"), "false");
  await idle.getByRole("button", { name: "Reorder Chat 0", exact: true }).waitFor();
  assert.equal(await status.evaluate(() => window.__PW_ORDER_WRITES__.length), 2);
  await status.close();

  // Custom order preserves the existing branch fold and the new Settings registry switch.
  const folded = await open(browser, server.url, { ...fixture, localSessions: 10 }, { width: 1100, height: 900 }, { extra: `${extra}
    window.__PW_STUB__.answers.sidebar_order = { custom: true, sessions: [], projects: [], revision: 1 };` });
  await sidebar(folded);
  const group = folded.getByRole("group", { name: "local-0", exact: true });
  // A project lists all its sessions: there is no "View all" (PRO-384).
  await folded.waitForFunction(() => document.querySelectorAll('[role="group"][aria-label="local-0"] [data-row-sessions]').length === 5);
  assert.equal(await group.getByRole("button", { name: "View all", exact: true }).count(), 0);
  await folded.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = folded.getByRole("main", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Appearance", exact: true }).click();
  await settings.getByTestId("appearance-sidebar").getByRole("button", { name: /^Sidebar/ }).click();
  const custom = settings.getByRole("switch", { name: "Arrange the sidebar by hand" });
  assert.equal(await custom.getAttribute("aria-checked"), "true");
  assert.equal(await settings.locator('[data-setting-id="general.customOrder"]').count(), 1);
  await custom.click();
  await folded.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.custom === false);
  await custom.click();
  await folded.waitForFunction(() => window.__PW_STUB__.answers.sidebar_order.custom === true);
  console.log("ok: WebKit session/project pointer drag, saved order reload, toggle, cross-window event, keyboard, announcements, status boundaries and reactive collapse");
} finally {
  await browser.close();
  server.close();
}
