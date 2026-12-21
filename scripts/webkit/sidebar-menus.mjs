#!/usr/bin/env node
// PRO-386: the sidebar's menus, dialogs and toasts, in WebKit at 1440×900,
// dark and light. With the right panel closed, an error toast stays clear of
// the composer and its Send button; the session menu is the designed list,
// fits the window, and clips no item; More omits manual Set status;
// Move to section has its heading, counts and a check; archiving says so
// with Restore, which puts the session back; the project menu is the
// designed list; the restore dialog asks "Restore on a new branch?" with the
// path on one line.
// pnpm build && node scripts/webkit/sidebar-menus.mjs
// Set SIDEBAR_MENUS_SHOTS to a directory to also save screenshots.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { LEGACY_SIDEBAR_SCRIPT, launch, open, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SIDEBAR_MENUS_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

function setup() {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, sidebarOpen: true, sidebarLayout: "simple" }));
  const answers = window.__PW_STUB__.answers;
  const at = new Date().toISOString();
  window.__ARCHIVED__ = [];
  // Pinning fails as a busy database does; archiving works and is recorded.
  answers.set_session_pinned = () => { throw "database is locked (SQLITE_BUSY)"; };
  answers.set_session_archived = ({ sessionId, archived }) => {
    window.__ARCHIVED__.push([sessionId, archived]);
    return null;
  };
  answers.local_sections = { revision: 1, sections: [{ id: "bugs", name: "Bugs", emoji: "🐞", sessions: ["local-s1"] }, { id: "release", name: "Release 0.9", emoji: "🚀", sessions: [] }] };
  const removed = {
    id: "removed-s2", projectPath: "/repos/p0", cwd: "/repos/p0", title: "Make slugify handle punctuation", created: at, modified: at, archived: false, pinned: false,
    worktreeRemoved: true, worktreeName: "make-slugify", branch: "raccoon/make-slugify-handle-punctuation", removedWorkspace: { path: "/Users/someone/code/tx-review-lab/.raccoon/worktrees/make-slugify-handle-punctuation-with-a-long-name" },
    tabs: [{ id: "removed-t", harness: "claude", title: "Slugify", model: "", permissionMode: "default", status: "idle", created: at, modified: at }], activeTab: "removed-t",
  };
  const list = answers.list_sessions;
  answers.list_sessions = () => [...(typeof list === "function" ? list() : list), removed];
  answers.preview_workspace_restore = {
    projectPath: "/repos/p0", path: "/Users/someone/code/tx-review-lab/.raccoon/worktrees/make-slugify-handle-punctuation-with-a-long-name", branch: null,
    commit: "a91c3e0f00000000000000000000000000000000", needsBranch: "raccoon/make-slugify-handle-punctuation was deleted after #14 merged.",
    suggestedBranch: "raccoon/make-slugify-handle-punctuation-2", legacy: false, sessionIds: ["removed-s2"],
  };
  answers["plugin:path|resolve_directory"] = "/Users/someone";
}

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  for (const colorScheme of ["dark", "light"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1440, height: 900 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n(${setup})()`, colorScheme });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await sidebar(page);
    const shot = async (name) => {
      if (!shots) return;
      await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
      await page.screenshot({ path: join(shots, `sidebar-menus-${name}-${colorScheme}.png`) });
    };
    const checks = {};
    const list = page.locator('[data-testid="conversation-list"]');
    const row = list.locator("li").filter({ hasText: "Local long session" }).first();
    await list.getByText("Local long session", { exact: true }).first().click();
    await page.locator("[data-composer-box]").first().waitFor();
    const menu = page.getByRole("menu").first();
    const openMenu = async () => {
      await row.hover();
      await row.getByRole("button", { name: /^Menu for / }).click();
      await menu.waitFor();
    };
    const close = async () => {
      // One Escape closes the menu and its submenu. A second would reach the
      // permission card, where Escape denies (PRO-382) and leaves Allow off.
      await page.keyboard.press("Escape");
      await page.getByRole("menu").first().waitFor({ state: "hidden" });
    };

    // The session menu: the designed list, opens to the right of the sidebar, inside the window, nothing clipped.
    await row.hover();
    const triggerBox = await row.getByRole("button", { name: /^Menu for / }).boundingBox();
    await openMenu();
    const placement = await menu.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const aside = document.querySelector('[data-testid="sidebar-rail"]') ?? document.querySelector("aside");
      const sb = aside?.getBoundingClientRect();
      return { side: node.getAttribute("data-side"), menuLeft: box.left, menuRight: box.right, sidebarRight: sb?.right ?? null };
    });
    const triggerRight = triggerBox ? triggerBox.x + triggerBox.width : null;
    checks["the session menu opens to the right of the sidebar"] =
      placement.side === "right" && triggerRight !== null && placement.menuLeft >= triggerRight - 1 && placement.sidebarRight !== null && placement.menuRight > placement.sidebarRight;
    if (!checks["the session menu opens to the right of the sidebar"]) console.log("session menu placement:", JSON.stringify({ ...placement, triggerRight }));
    const items = await menu.locator(':scope > [role^="menuitem"]').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    const fit = await menu.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const clipped = [...node.querySelectorAll('[role^="menuitem"] span')].filter((span) => span.scrollWidth > span.clientWidth + 0.5).map((span) => span.textContent);
      return { bottom: box.bottom, height: box.height, clipped, inWindow: box.bottom <= innerHeight && box.right <= innerWidth };
    });
    checks["the session menu is the designed 3-group list"] =
      items[0] === "Rename" &&
      items[1]?.startsWith("Pin This Conversation") &&
      items[2] === "Pin Entire Project" &&
      items[3] === "Mark Unread" &&
      items[4] === "Copy" &&
      items[5] === "Fork" &&
      items[6] === "Split" &&
      items[7] === "More" &&
      items.some((label) => label.startsWith("Archive")) &&
      items.at(-1) === "Delete";
    checks["the session menu fits the window and clips no item"] = fit.inWindow && fit.clipped.length === 0 && fit.height < 460;
    if (!checks["the session menu is the designed 3-group list"] || !checks["the session menu fits the window and clips no item"]) console.log(JSON.stringify({ items, fit }));

    // Copy > submenu lists Conversation Name, Conversation ID, Project Name, Copy link, opening to the right of the menu.
    await menu.getByRole("menuitem", { name: "Copy" }).hover();
    await page.getByRole("menuitem", { name: "Conversation Name" }).waitFor();
    const copySub = page.getByRole("menu").last();
    const subPlacement = await page.evaluate(() => {
      const menus = [...document.querySelectorAll('[role="menu"]')];
      const parent = menus[0]?.getBoundingClientRect();
      const subEl = menus.at(-1);
      const sub = subEl?.getBoundingClientRect();
      return { subSide: subEl?.getAttribute("data-side") ?? null, parentRight: parent?.right ?? null, subLeft: sub?.left ?? null };
    });
    checks["Copy submenu opens to the right of the session menu"] =
      subPlacement.subSide === "right" && subPlacement.parentRight !== null && subPlacement.subLeft !== null && subPlacement.subLeft >= subPlacement.parentRight - 16;
    const copyItems = await copySub.locator(':scope > [role^="menuitem"]').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    checks["Copy submenu has Conversation Name, ID, Project Name, and Copy link"] =
      JSON.stringify(copyItems) === JSON.stringify(["Conversation Name", "Conversation ID", "Project Name", "Copy link"]);

    // Move off Copy before opening More > so Radix's submenu safe-triangle doesn't hold Copy open.
    await menu.getByRole("menuitem", { name: "Rename" }).hover();
    await menu.getByRole("menuitem", { name: "More" }).hover();
    const moveItem = page.getByRole("menuitem", { name: "Move to section" });
    await moveItem.waitFor();
    checks["More submenu omits removed manual Set status"] = (await page.getByRole("menuitem", { name: "Set status" }).count()) === 0;
    // Move to section under More >: a heading, the sections with counts, a check on the current one, Remove from section.
    await moveItem.hover();
    const move = page.getByRole("menu").last();
    await move.getByRole("menuitemradio", { name: /Bugs/ }).waitFor();
    checks["Move to section has its heading, counts and a check, and no Main list"] = (await move.getByText("Move to section", { exact: true }).count()) === 1
      && (await move.getByRole("menuitemradio", { name: /Bugs/ }).getAttribute("aria-checked")) === "true"
      && (await move.getByRole("menuitem", { name: "Main list" }).count()) === 0
      && (await move.getByText("Back under local-0").count()) === 1;
    await shot("move-to-section");
    await close();

    // An error toast with the panel closed: anchored in the bottom-right notice column inside the window.
    await openMenu();
    await menu.getByRole("menuitem", { name: /^Pin This Conversation/ }).click();
    const toast = page.locator('[role="alert"][data-error-toast]').first();
    await toast.waitFor();
    await page.waitForTimeout(400);
    const clear = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('[data-notice-column="bottom"] [data-error-toast], [data-notice-column="bottom"] [data-testid=archive-notice]')].map((node) => node.getBoundingClientRect());
      const composer = document.querySelector("[data-composer-box]")?.getBoundingClientRect();
      const send = document.querySelector('[data-composer-box] button[type="submit"], [data-composer-box] button[aria-label*="Send" i]')?.getBoundingClientRect();
      const overlaps = (a, b) => !!b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      return {
        count: cards.length,
        inWindow: cards.length > 0 && cards.every((box) => box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight),
        rightEdge: cards.length > 0 && cards.every((box) => innerWidth - box.right <= 24),
        clearsComposer: cards.length > 0 && cards.every((box) => !overlaps(box, composer) && !overlaps(box, send)),
      };
    });
    checks["no toast covers the composer or Send at 1440×900 with the panel closed"] = clear.inWindow && clear.rightEdge && clear.clearsComposer;
    // Nor the permission card above the composer: its Allow stays clickable.
    const allow = await page.getByRole("button", { name: /^Allow/ }).first().evaluate((node) => {
      const box = node.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === node || node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    checks["the lifted toast leaves the permission card's Allow reachable"] = allow;
    if (!checks["no toast covers the composer or Send at 1440×900 with the panel closed"]) console.log(JSON.stringify(clear));
    await shot("error-toast");
    await toast.getByRole("button", { name: "Close" }).click();

    // Archive: "Archived <title>" with Restore, which puts it back.
    await openMenu();
    await menu.getByRole("menuitem", { name: /^Archive/ }).click();
    const notice = page.getByTestId("archive-notice");
    await notice.waitFor();
    checks["archiving says what went, with Restore"] = (await notice.textContent()).includes("Archived Local long session");
    await shot("archive-toast");
    await notice.getByRole("button", { name: "Restore" }).click();
    await notice.waitFor({ state: "detached" });
    const archived = await page.evaluate(() => window.__ARCHIVED__);
    checks["Restore unarchives it"] = JSON.stringify(archived) === JSON.stringify([["local-s1", true], ["local-s1", false]]);

    // The project menu.
    await page.getByRole("button", { name: "local-0 overview" }).hover();
    await page.getByRole("button", { name: "Project menu for local-0" }).click();
    await menu.waitFor();
    const project = await menu.locator(':scope > [role^="menuitem"]').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    const projectFit = await menu.evaluate((node) => [...node.querySelectorAll("[data-menu-kbd]")].every((kbd) => kbd.getBoundingClientRect().right <= node.getBoundingClientRect().right - 4));
    checks["the project menu's key hints sit inside it"] = projectFit;
    checks["the project menu is the designed list"] = project[0].startsWith("New session") && project[1].startsWith("Start from a branch, issue or PR…") && project.includes("Project settings") && project.includes("Scripts and actions") && project.includes("Open in")
      && project.includes("Hide projectHidden from the sidebar; sessions keep running") && project.at(-1) === "Remove project…The folder on disk is left as it is.";
    if (!checks["the project menu is the designed list"]) console.log(JSON.stringify(project));
    await shot("project-menu");
    await close();

    // Removed workspaces is hidden under Projects; switch to the flat list view to exercise Restore workspace….
    checks["Removed workspaces is hidden from the project sidebar"] = (await list.getByText(/Removed workspaces/).count()) === 0;
    await page.getByRole("button", { name: /^View/ }).click();
    await page.getByRole("menuitem", { name: /Group By/i }).hover();
    await page.getByRole("menuitemradio", { name: "None" }).click();
    await list.getByText(/Removed workspaces/).click();
    const removedRow = list.locator('[data-row-sessions="removed-s2"]').first();
    await removedRow.hover();
    await removedRow.getByRole("button", { name: /^Menu for / }).click();
    await menu.getByRole("menuitem", { name: "More" }).hover();
    const restoreItem = page.getByRole("menuitem", { name: "Restore workspace…" });
    await restoreItem.waitFor();
    await restoreItem.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Restore on a new branch?" }).waitFor();
    // The dialog asks for the home directory on its own, apart from the preview the heading waits for, and writes the
    // path in full until it knows it: measured then, no path started with ~/ (a busy Linux runner). Measured once it does.
    await dialog.locator("dd", { hasText: /^~\// }).waitFor();
    const restore = await dialog.evaluate((node) => {
      const path = [...node.querySelectorAll("dd")].find((dd) => dd.textContent.startsWith("~/"));
      const box = path?.getBoundingClientRect();
      return { path: path?.textContent, oneLine: !!box && box.height < 24, cards: node.querySelectorAll('[role="radio"]').length, title: getComputedStyle(node.querySelector("h2")).fontSize };
    });
    checks["the restore dialog has the designed title, Commit and a home-relative path on one line, and both choices"] = restore.path?.startsWith("~/code/tx-review-lab/") && restore.oneLine && restore.cards === 2 && restore.title === "16px" && (await dialog.getByRole("button", { name: /Restore session/ }).count()) === 1;
    if (!checks["the restore dialog has the designed title, Commit and a home-relative path on one line, and both choices"]) console.log(JSON.stringify(restore));
    await shot("restore-dialog");
    await page.keyboard.press("Escape");

    checks["no page errors"] = errors.length === 0;
    if (errors.length) console.log(errors.join("\n"));
    failed += report(`sidebar-menus ${colorScheme}`, checks);
    await page.close();
  }

  // Narrow viewport flip check: sidebar menu stays fully on screen when there is no room to the right.
  {
    const narrow = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 420, height: 800 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n(${setup})()`, colorScheme: "dark" });
    narrow.setDefaultTimeout(30_000);
    await sidebar(narrow);
    const row = narrow.locator('[data-testid="conversation-list"] li').filter({ hasText: "Local long session" }).first();
    await row.hover();
    await row.getByRole("button", { name: /^Menu for / }).click();
    const narrowMenu = narrow.getByRole("menu").first();
    await narrowMenu.waitFor();
    const box = await narrowMenu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { side: el.getAttribute("data-side"), left: r.left, right: r.right, top: r.top, bottom: r.bottom, innerWidth, innerHeight };
    });
    failed += report("sidebar-menus narrow flip", {
      "at 420px wide, the session menu flips/shifts to stay fully on screen": box.left >= -1 && box.right <= box.innerWidth + 1 && box.top >= -1 && box.bottom <= box.innerHeight + 1,
    }, box);
    await narrow.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
