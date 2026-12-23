#!/usr/bin/env node
// PRO-187: real WebKit right-clicks and Shift+F10 on project, conversation,
// chat and file rows. Run after pnpm build: node scripts/webkit/context-menus.mjs
import assert from "node:assert/strict";
import { LEGACY_SIDEBAR_SCRIPT, launch, open, openRightPanelTab, serve, sidebar } from "./harness.mjs";

function setup(layout) {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarLayout: layout, sidebarOpen: true, panelOpen: true, tabStrip: true }));
  const at = "2026-11-05T10:00:00Z";
  const tab = (id, title) => ({ id, title, harness: "claude", model: "", permissionMode: "default", status: "idle", created: at, modified: at });
  Object.assign(window.__PW_STUB__.answers, {
    list_projects: { projects: [{ path: "/repos/p0", name: "local-0", kind: "git" }], lastSelected: "/repos/p0" },
    list_sessions: [{ id: "context-session", projectPath: "/repos/p0", cwd: "/repos/p0", title: "Context session", created: at, modified: at, archived: false, pinned: false, worktreeRemoved: false, branch: "main", tabs: [tab("first", "First conversation"), tab("second", "Second conversation")], activeTab: "first" }],
    list_workspaces: [{ path: "/repos/p0", name: "local-0", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
    list_dir: [{ path: "README.md", name: "README.md", isDir: false }],
    load_tab_events: [], tab_pane: null, pty_shells: [], pty_detach_all: null, browser_pages: [], set_active_tab: null,
    work_status: { isRepo: true, dirty: false, branch: "main", defaultBranch: "main", head: "abc" },
    working_changes: ["abc", []],
  });
}

const server = await serve();
const browser = await launch();
try {
  for (const layout of ["simple", "list"]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1280, height: 800 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n(${setup})(${JSON.stringify(layout)})` });
    page.setDefaultTimeout(30_000);
    await sidebar(page);
    const menu = page.getByRole("menu");
    const close = async () => {
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
    };
    const actions = async () => menu.locator('[role^="menuitem"]').evaluateAll((items) => items.map((item) => ({
      role: item.getAttribute("role"), label: item.textContent.trim(), checked: item.getAttribute("aria-checked"),
    })));

    const assertMenuRightOfSidebar = async (triggerBox, label) => {
      const m = await page.evaluate(() => {
        const menuEl = document.querySelector('[role="menu"]');
        const aside = document.querySelector('[data-testid="sidebar-rail"]') ?? document.querySelector("aside");
        const mr = menuEl?.getBoundingClientRect();
        const sr = aside?.getBoundingClientRect();
        return {
          side: menuEl?.getAttribute("data-side") ?? null,
          menuLeft: mr?.left ?? null,
          menuRight: mr?.right ?? null,
          sidebarRight: sr?.right ?? null,
          viewportWidth: innerWidth,
        };
      });
      const triggerRight = triggerBox ? triggerBox.x + triggerBox.width : null;
      assert.equal(m.side, "right", `${layout} ${label}: expected data-side="right", got ${JSON.stringify(m)}`);
      assert.ok(m.menuLeft !== null && triggerRight !== null && m.menuLeft >= triggerRight - 1, `${layout} ${label}: expected menu right of trigger, got ${JSON.stringify({ ...m, triggerRight })}`);
      assert.ok(m.menuRight !== null && m.sidebarRight !== null && m.menuRight > m.sidebarRight, `${layout} ${label}: expected menu extending into main area, got ${JSON.stringify(m)}`);
    };

    if (layout === "simple") {
      const title = page.getByRole("button", { name: "local-0 overview" });
      await title.click({ button: "right" });
      await menu.waitFor();
      const expected = await actions();
      assert(expected.some((item) => item.label.includes("Autopilot…")));
      await close();
      await title.focus();
      await page.keyboard.press("Shift+F10");
      await menu.waitFor();
      assert.deepEqual(await actions(), expected);
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
      await close();
      await title.hover();
      const projectTrigger = page.getByRole("button", { name: "Project menu for local-0" });
      const projectTriggerBox = await projectTrigger.boundingBox();
      await projectTrigger.click();
      await menu.waitFor();
      await assertMenuRightOfSidebar(projectTriggerBox, "project menu");
      assert.deepEqual(await actions(), expected);
      await close();
    }

    const conversation = page.locator('[data-testid="conversation-list"]').getByRole("button", { name: layout === "simple" ? "main, Context session" : "Context session", exact: true });
    await conversation.hover();
    const rowTrigger = page.getByRole("button", { name: "Menu for Context session", exact: true });
    const rowTriggerBox = await rowTrigger.boundingBox();
    await rowTrigger.click();
    await menu.waitFor();
    await assertMenuRightOfSidebar(rowTriggerBox, "conversation menu");
    const expected = await actions();
    // The grouped 3-section menu: Rename / Pin / Mark Unread | Copy / Fork / Split / More | Archive / Delete.
    assert.equal(expected[0].label, "Rename");
    assert(expected.some((item) => item.label === "Copy"));
    assert(expected.some((item) => item.label === "More"));
    assert.equal(expected.at(-1).label, "Delete");
    await close();
    await conversation.click({ button: "right" });
    await menu.waitFor();
    assert.deepEqual(await actions(), expected);
    await close();
    await conversation.focus();
    await page.keyboard.press("Shift+F10");
    await menu.waitFor();
    assert.deepEqual(await actions(), expected);
    await close();
    await conversation.click();

    await openRightPanelTab(page, "files");
    const file = page.getByRole("treeitem", { name: "README.md" });
    await file.click({ button: "right" });
    await menu.waitFor();
    const fileActions = await actions();
    // PRO-402: the file menu of 06.05, in order.
    assert.deepEqual(
      fileActions.map((item) => item.label.replace(/(↵|⌥⌘C|Ctrl\+?Alt\+?C)$/i, "")),
      ["View", "View diff", "Attach in chatAdds @README.md", "Open in", "Copy path", "Copy relative path", "Reveal in Finder", "Discard changes"],
    );
    await close();
    const tree = page.getByRole("tree");
    await tree.focus();
    await page.keyboard.press("Shift+F10");
    await menu.waitFor();
    assert.deepEqual(await actions(), fileActions);
    await close();

    const defaults = await page.evaluate(() => {
      const cancelled = (target) => {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const input = document.createElement("textarea");
      document.body.append(input);
      const textField = cancelled(input);
      input.remove();
      return { surface: cancelled(document.querySelector("main")), textField };
    });
    assert.deepEqual(defaults, { surface: true, textField: false });
    console.log(`ok  ${layout}: right-click and Shift+F10 menus, focus, and native-menu suppression`);

    // A chat's own menu: the header's chat switcher lists the session's chats (#2060), each with a ⋮ of its own.
    const chip = page.getByTestId("session-chat-tab-menu-trigger");
    const chats = page.getByRole("dialog", { name: "Chats in this session" });
    await chip.focus();
    await page.keyboard.press("Enter");
    await chats.waitFor();
    assert.deepEqual(await chats.locator('[data-testid^="chat-tab-select-"]').evaluateAll((rows) => rows.map((row) => row.querySelector(".truncate").textContent.trim())), ["First conversation", "Second conversation"], `${layout}: the switcher lists the session's chats`);
    const more = chats.getByRole("button", { name: "Actions for Second conversation" });
    await more.click();
    await menu.waitFor();
    const chatActions = await actions();
    assert.deepEqual(chatActions.map((item) => item.label), ["Rename", "Fork chat", "Open side by side", "Move up", "Close chat"], `${layout}: what the last chat's menu offers`);
    await close();
    await chats.waitFor();
    await more.focus();
    await page.keyboard.press("Enter");
    await menu.waitFor();
    assert.deepEqual(await actions(), chatActions, `${layout}: the same by keyboard`);
    await close();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Actions for Second conversation");
    await page.keyboard.press("Escape");
    await chats.waitFor({ state: "detached" });
    // Its first row goes to that chat, and the chip says so.
    await chip.click();
    await chats.getByTestId("chat-tab-select-second").click();
    await chats.waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Chats in this session \(2 of 2\): Second conversation/ }).waitFor();
    console.log(`ok  ${layout}: the header's chat switcher and a chat's own menu, by mouse and keyboard`);
    await page.close();
  }

  // Narrow viewport flip check: sidebar menu stays fully on screen when there is no room to the right.
  {
    const narrow = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 420, height: 800 }, { extra: `${LEGACY_SIDEBAR_SCRIPT}\n(${setup})("simple")` });
    narrow.setDefaultTimeout(30_000);
    await sidebar(narrow);
    const conversation = narrow.locator('[data-testid="conversation-list"]').getByRole("button", { name: "main, Context session", exact: true });
    await conversation.hover();
    await narrow.getByRole("button", { name: "Menu for Context session", exact: true }).click();
    const narrowMenu = narrow.getByRole("menu").first();
    await narrowMenu.waitFor();
    const box = await narrowMenu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, innerWidth, innerHeight };
    });
    assert.ok(box.left >= -1 && box.right <= box.innerWidth + 1 && box.top >= -1 && box.bottom <= box.innerHeight + 1, `narrow viewport: menu stayed on screen: ${JSON.stringify(box)}`);
    await narrow.close();
    console.log("ok  narrow viewport: sidebar menu flips/shifts to stay fully on screen");
  }
} finally {
  await browser.close();
  server.close();
}
