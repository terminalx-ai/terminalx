#!/usr/bin/env node
// WebKit layout check (PRO-61): in a short window the sidebar's list of
// conversations is one scroll container between the fixed top (the titlebar
// and the destinations) and the fixed account row, and its last row can be
// scrolled into view. The bar of picked sessions, while there is one, stands
// between the list and that row and does not scroll either. Runs the built app (`pnpm build`) in Playwright's WebKit
// with a Tauri bridge stub, in the project view (signed in) and in the flat
// chat list (signed out).
//
// The organization header (name, running-slots chip, + and menu) is checked
// in cloud-sections.mjs. Not checked since the chat-first sidebar (#484): the
// tree's End key, since the sidebar has no tree keyboard navigation.
//
//   pnpm build && npx playwright install webkit && pnpm test:webkit-layout
import { launch, open, report, serve, sidebar } from "./harness.mjs";

const server = await serve();

// Thirty conversations over thirty projects (a project without one is not
// listed): a row per project in the project view, a row per conversation in
// the flat list, newest first, so "Chat 29" is last in both.
const fixtures = [
  { name: "project view", fixture: { cloud: true, localProjects: 30, localSessions: 30 }, last: "topic/29, Chat 29" },
  { name: "flat list", fixture: { cloud: false, localProjects: 30, localSessions: 30 }, last: "Chat 29", folds: true, extra: `localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarLayout: "list" }));` },
];

const browser = await launch();
let failed = 0;
for (const { name, fixture, last, folds = false, extra = "" } of fixtures) {
  const page = await open(browser, server.url, fixture, { width: 1360, height: 520 }, { extra });
  const rail = await sidebar(page);
  const list = rail.locator('[data-testid="conversation-list"]');
  const lastRow = list.getByRole("button", { name: last, exact: true });
  // The flat list's groups show their first rows and fold the rest behind "Show N more" (da39b8994, #2045).
  if (folds) await list.getByRole("button", { name: /^Show \d+ more$/ }).click();
  await lastRow.waitFor({ state: "attached" });
  // Where the list and what frames it are, before any scrolling.
  const frame = () =>
    list.evaluate((element) => {
      const rail = element.closest('[data-testid="sidebar-rail"]');
      const top = (selector) => rail.querySelector(selector).getBoundingClientRect().top;
      return { titlebarTop: top('[data-testid="sidebar-titlebar"]'), destinationsTop: top('[data-testid="destination-list"]'), footerTop: top('[data-testid="sidebar-footer"]') };
    });
  const layout = await list.evaluate((element) => {
    const style = getComputedStyle(element);
    const footerEl = element.nextElementSibling;
    const footer = footerEl.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { overflowY: style.overflowY, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight, bottom: box.bottom, footerTop: footer.top, footerIsSidebarFooter: footerEl.dataset.testid === "sidebar-footer" || (footerEl.hasAttribute("data-sidebar-footer-frame") && footerEl.firstElementChild?.dataset.testid === "sidebar-footer"), viewport: innerHeight };
  });
  const before = await frame();
  const scrolled = await list.evaluate((element) => {
    element.scrollTop = 200;
    return element.scrollTop;
  });
  const whileScrolled = await frame();
  await list.evaluate((element) => (element.scrollTop = 0));
  await list.hover({ position: { x: 60, y: 20 } });
  await page.mouse.wheel(0, 10_000);
  await page.waitForTimeout(300);
  const wheeled = await list.evaluate((element) => element.scrollTop);
  await list.evaluate((element) => (element.scrollTop = 0));
  await lastRow.scrollIntoViewIfNeeded();
  const lastVisible = await lastRow.evaluate((row, listBottom) => {
    const box = row.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= listBottom + 0.5;
  }, layout.footerTop);
  // View → Select sessions brings the bar, which takes its height from the list and nothing from the rows' reach.
  await rail.getByTestId("sidebar-filter").click();
  await page.getByTestId("view-select-sessions").click();
  const picking = rail.getByTestId("sidebar-bulk-bar");
  await picking.waitFor();
  await lastRow.scrollIntoViewIfNeeded();
  const withBar = await list.evaluate((element) => {
    const bar = element.nextElementSibling.getBoundingClientRect();
    return { bottom: element.getBoundingClientRect().bottom, barTop: bar.top, barBottom: bar.bottom, footerTop: element.nextElementSibling.nextElementSibling.getBoundingClientRect().top };
  });
  const lastVisibleWithBar = await lastRow.evaluate((row, bottom) => row.getBoundingClientRect().bottom <= bottom + 0.5, withBar.barTop);
  failed += report(
    name,
    {
      "the list scrolls (overflow-y auto)": layout.overflowY === "auto",
      "its content overflows it": layout.scrollHeight > layout.clientHeight,
      "the list ends at the footer row, inside the window": layout.footerIsSidebarFooter && Math.abs(layout.bottom - layout.footerTop) < 1 && layout.footerTop < layout.viewport,
      "setting scrollTop moves it": scrolled > 0,
      "the titlebar, the destinations and the footer row stay put while it scrolls": JSON.stringify(whileScrolled) === JSON.stringify(before),
      "the wheel over the list moves it": wheeled > 0,
      "the last row scrolls into view above the footer row": lastVisible,
      "while sessions are picked the bar stands between the list and the footer row": Math.abs(withBar.bottom - withBar.barTop) < 1 && Math.abs(withBar.barBottom - withBar.footerTop) < 1,
      "and the last row still scrolls into view, above the bar": lastVisibleWithBar,
    },
    { layout, before, whileScrolled, scrolled, wheeled, withBar },
  );
  await page.close();
}
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
