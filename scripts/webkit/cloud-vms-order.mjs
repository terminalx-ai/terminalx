#!/usr/bin/env node
// WebKit check: the Cloud VMs page never moves a card out from under the
// reader. A VM that starts or stops sorts elsewhere, so while the pointer is
// over the list, or the keyboard is in it, each card stays where it is and
// says its new state there. Once both have left, the list takes its order.
//
// With SCREENSHOTS=<dir> it also saves the screens, in light and dark.
//
//   pnpm build && npx playwright install webkit && node scripts/webkit/cloud-vms-order.mjs
import { FOCUS_NEXT, launch, open, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SCREENSHOTS ?? null;
const server = await serve();
const browser = await launch();
let failed = 0;

const extra = `(() => {
  const stub = window.__PW_STUB__;
  const now = Date.now();
  stub.answers.account_status = { ...stub.answers.account_status, identity: { name: "Alice", email: "a@b.c", organization: "Orchard", organizationId: "org-a" }, multiOrg: true,
    organizations: [{ id: "org-a", name: "Orchard", slug: "orchard", role: "owner", isPersonal: false, cloud: { enabled: true, flags: {} } }] };
  window.__STATES__ = { apple: "suspended", pear: "ready", plum: "suspended" };
  const ws = ([name, state]) => ({ workspace: { id: "w-" + name, orgId: "org-a", name, provider: "local-docker", state, accessMode: "private", authority: "manage", createdAt: 1, updatedAt: now, lastActivityAt: now, releaseDisposition: null, repositories: [] }, latestOperation: null });
  stub.answers.cloud_catalog_load = { version: 1, createMemory: {}, orgs: {} };
  stub.answers.cloud_workspaces = () => ({ workspaces: Object.entries(window.__STATES__).map(ws), quota: { used: 3, limit: 5, running: { used: 1, limit: 5 } } });
  stub.answers.cloud_workspace_repositories = () => ({ configured: true, repositories: [] });
})();`;

for (const colorScheme of shots ? ["light", "dark"] : ["dark"]) {
  const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1100, height: 760 }, { extra, colorScheme });
  page.setDefaultTimeout(12_000);
  await sidebar(page);
  await page.getByTestId("sidebar-rail").getByRole("button", { name: /^Cloud VMs/ }).click();
  const cards = page.getByTestId("cloud-vm-card");
  await cards.nth(2).waitFor();
  const order = () => cards.evaluateAll((items) => items.map((item) => item.dataset.workspace.slice(2)).join(" "));
  const shot = async (label) => {
    if (shots) await page.screenshot({ path: `${shots}/${label}-${colorScheme}.png` });
  };
  // The list is read again without moving the pointer or the focus, as when the window comes back to the front.
  const change = async (states) => {
    // Coming back re-reads the list at most every two seconds.
    await page.waitForTimeout(2_100);
    await page.evaluate((next) => {
      window.__STATES__ = next;
      window.dispatchEvent(new Event("focus"));
    }, states);
    await page.waitForFunction((next) => [...document.querySelectorAll('[data-testid="cloud-vm-card"]')].every((card) => {
      const running = next[card.dataset.workspace.slice(2)] === "ready";
      return running !== card.textContent.includes("Stopped");
    }), states);
  };
  const first = await order();
  const apple = cards.filter({ hasText: "apple" });
  await apple.hover();
  const before = await apple.boundingBox();
  await shot("1-pointer-on-apple");
  await change({ apple: "ready", pear: "suspended", plum: "suspended" });
  const after = await apple.boundingBox();
  const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="cloud-vm-card"]')?.dataset.workspace, [before.x + before.width / 2, before.y + before.height / 2]);
  const held = await order();
  await shot("2-apple-started");
  await page.mouse.move(5, 5);
  await page.waitForFunction(() => document.querySelector('[data-testid="cloud-vm-card"]').dataset.workspace === "w-apple");
  const left = await order();
  await shot("3-pointer-left");
  failed += report(`pointer (${colorScheme})`, {
    "a running VM is first": first.startsWith("pear"),
    "a VM that starts stays under the pointer": held === first && under === "w-apple" && Math.abs(before.y - after.y) < 1,
    "the list is sorted once the pointer leaves": left.startsWith("apple"),
  }, { first, held, under, left });

  // The keyboard: from the page's own button above into the first card.
  await page.getByTestId("cloud-vms-new").focus();
  for (let presses = 0; presses < 12 && !(await page.evaluate(() => !!document.activeElement.closest('[data-testid="cloud-vms-list"]'))); presses++) await page.keyboard.press(FOCUS_NEXT);
  const inside = await page.evaluate(() => !!document.activeElement.closest('[data-testid="cloud-vms-list"]'));
  await change({ apple: "suspended", pear: "suspended", plum: "ready" });
  const typed = await order();
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForFunction(() => document.querySelector('[data-testid="cloud-vm-card"]').dataset.workspace === "w-plum");
  failed += report(`keyboard (${colorScheme})`, {
    "Tab reaches the cards": inside,
    "the cards stay while the keyboard is on one": typed === left,
    "the list is sorted once the focus leaves": (await order()).startsWith("plum"),
  }, { left, typed });
  await page.close();
}

await browser.close();
server.close();
if (failed) process.exit(1);
