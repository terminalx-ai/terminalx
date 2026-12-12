// PRO-164: real WebKit menus, live runtime status groups and window preference persistence.
// Run after pnpm build: node scripts/webkit/session-status.mjs
import { launch, open, openCloudSession, serve, sidebar } from "./harness.mjs";
import { strict as assert } from "node:assert";

const server = await serve();
const browser = await launch();
try {
  const page = await open(browser, server.url, { cloud: false, localProjects: 2, localSessions: 6 }, { width: 1360, height: 820 }, { extra: `
    const backend = window.__PW_STUB__;
    const statuses = ["waiting", "in_progress", "completed", "idle", "idle", "waiting"];
    backend.answers.list_sessions.forEach((session, i) => {
      session.tabs[0].status = statuses[i];
    });
    backend.answers.session_summaries = [];
    backend.answers.chats_dir = "/Chats";
  ` });
  page.setDefaultTimeout(30_000);
  const rail = await sidebar(page);
  await rail.getByTestId("sidebar-filter").click();
  await page.getByRole("menuitem", { name: /^Group By/ }).hover();
  await page.getByRole("menuitemradio", { name: "Status", exact: true }).click();
  await rail.getByRole("button", { name: "Needs attention 2", exact: true }).waitFor();
  assert.deepEqual(
    await rail.locator("[data-status-group]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-status-group"))),
    ["needs_attention", "running", "unread", "idle"],
  );
  await rail.getByRole("button", { name: "Running 1", exact: true }).waitFor();
  await rail.getByRole("button", { name: "Unread 1", exact: true }).waitFor();
  await rail.getByRole("button", { name: "Idle 2", exact: true }).waitFor();

  // Manual workflow "Set status" submenu is removed from session menus.
  await rail.getByRole("button", { name: "Chat 0", exact: true }).hover();
  await rail.getByRole("button", { name: "Menu for Chat 0", exact: true }).click();
  await page.getByRole("menuitem", { name: "More", exact: true }).hover();
  await page.getByRole("menuitem", { name: "Move to section", exact: true }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "Set status", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });

  // Live runtime updates move rows between status groups and update counts immediately.
  await page.evaluate(() => {
    const session = window.__PW_STUB__.answers.list_sessions[0];
    session.tabs = session.tabs.map((tab) => ({ ...tab, status: "completed" }));
    window.__PW_STUB__.emit("session_updated", { ...session });
  });
  await rail.getByRole("button", { name: "Needs attention 1", exact: true }).waitFor();
  await rail.getByRole("button", { name: "Unread 2", exact: true }).waitFor();

  await rail.getByTestId("sidebar-filter").click();
  await page.getByRole("menuitem", { name: /^Sort By/ }).hover();
  await page.getByRole("menuitemradio", { name: "Last Prompt", exact: true }).click();
  await rail.getByTestId("sidebar-filter").click();
  await page.getByTestId("view-advanced-toggle").click();
  await page.getByRole("menuitem", { name: "Filters", exact: true }).hover();
  const projectFilter = page.getByRole("menuitem", { name: /^Project/ });
  await projectFilter.waitFor();
  await projectFilter.hover();
  const search = page.getByRole("textbox", { name: "Search projects" });
  await search.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search projects");
  const allProjects = page.getByRole("menuitemradio", { name: "All projects", exact: true });
  await allProjects.hover();
  assert.equal(await allProjects.evaluate((item) => item === document.activeElement), true);
  await page.keyboard.press("ArrowUp");
  assert.equal(await search.evaluate((input) => input === document.activeElement), true);
  await page.keyboard.type("local-0");
  assert.equal(await page.getByRole("menuitemradio", { name: "local-1", exact: true }).count(), 0);
  await page.getByRole("menuitemradio", { name: "local-0", exact: true }).hover();
  assert.equal(await search.evaluate((input) => input === document.activeElement), true);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  assert.equal(await search.evaluate((input) => input === document.activeElement), true);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  // From one item to the next, Radix moves focus from a timer (react-roving-focus: setTimeout(focusFirst)). Enter
  // pressed before it ran chose All projects (a Linux runner: 2 ms between the keys, five groups). Enter once local-0
  // has focus; the field's own ArrowDown and the first item's ArrowUp move focus at once.
  const project = page.getByRole("menuitemradio", { name: "local-0", exact: true });
  await page.waitForFunction((item) => item === document.activeElement, await project.elementHandle());
  await page.keyboard.press("Enter");
  await rail.getByRole("button", { name: "Unread 2", exact: true }).waitFor();
  assert.equal(await rail.locator("[data-status-group]").count(), 2);
  await rail.getByRole("button", { name: "Unread 2", exact: true }).click();
  assert.equal(await rail.getByRole("button", { name: "Chat 0", exact: true }).count(), 0);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("raccoon.prefs.sidebar.main")));
  assert.equal(saved.sidebarLayout, "status");
  assert.equal(saved.sidebarSort, "created");
  assert.equal(saved.sidebarProject, "/repos/p0");
  await page.reload();
  await rail.getByRole("button", { name: "Unread 1", exact: true }).waitFor();
  assert.equal(await rail.getByRole("button", { name: "Unread 1", exact: true }).getAttribute("aria-expanded"), "false");
  if (process.env.SHOTS) await page.screenshot({ path: "/tmp/pro164-sidebar.png" });
  console.log("PASS: live status groups, counts, collapse, project search, sort and window preferences in headless WebKit");
  await page.close();

  const cloud = await open(browser, server.url, { session: { role: "manager", manualStatus: "in_progress", title: "Cloud status review", lines: 1 } }, { width: 1360, height: 820 }, { extra: `
    window.__PW_STATUS_UPDATES__ = [];
    const send = window.__PW_STUB__.answers.cloud_remote_send;
    window.__PW_STUB__.answers.cloud_remote_send = (args) => {
      if (args.frame.method === "session.update") window.__PW_STATUS_UPDATES__.push(args.frame.params);
      return send(args);
    };
    window.__PW_STUB__.answers.set_session_status = () => { throw new Error("Cloud status reached the local setter"); };
    window.__PW_STUB__.answers.cloud_workspace_resume = () => { throw new Error("Status must not wake a workspace"); };
  ` });
  await openCloudSession(cloud, "Cloud status review");
  await cloud.keyboard.press("Meta+K");
  const palette = cloud.getByRole("dialog");
  await palette.getByRole("combobox", { name: "Command palette search" }).fill("status");
  await palette.getByRole("option", { name: /Toggle status bar/ }).waitFor();
  assert.equal(await palette.getByRole("option", { name: /Set status…/ }).count(), 0);
  assert.deepEqual(await cloud.evaluate(() => window.__PW_STATUS_UPDATES__), []);
  await cloud.close();
  console.log("PASS: cloud palette omits manual Set status command");
} finally {
  await browser.close();
  server.close();
}
