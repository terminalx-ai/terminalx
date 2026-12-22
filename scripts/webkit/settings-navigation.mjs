#!/usr/bin/env node
// Grouped Settings modal navigation in WebKit. Run after pnpm build.
// SETTINGS_NAV_SHOTS captures light/dark review artifacts. The bridge fixtures
// use synthetic projects; no real account, credentials or repositories are read.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, report, serve } from "./harness.mjs";

const shots = process.env.SETTINGS_NAV_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await serve();
const browser = await launch();
let failed = 0;
const runs = shots
  ? ["light", "dark"].flatMap((mode) => [720, 1280].map((width) => ({ mode, width })))
  : [{ mode: "dark", width: 720 }, { mode: "light", width: 1280 }];
try {
  for (const { mode, width } of runs) {
    const projectCount = width === 720 ? 18 : 2;
    const page = await open(browser, server.url, { cloud: false, localProjects: projectCount, mergedCleanup: true }, { width, height: width === 720 ? 720 : 960 }, {
      extra: `localStorage.setItem("raccoon.mode", ${JSON.stringify(mode)});
        window.__PW_STUB__.answers.merged_cleanup_sweep = { unreadable: [], statuses: [] };
        window.__PW_STUB__.answers.experimental_settings = { nativeCodex: false };
        window.__PW_STUB__.answers.list_projects.projects[0].name = "A repository with a very long name that should be truncated";`,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings", exact: true });
    const nav = settings.getByRole("navigation", { name: "Settings sections" });
    await nav.waitFor();

    const groups = await nav.getByRole("group").evaluateAll((elements) =>
      elements.map((element) => document.getElementById(element.getAttribute("aria-labelledby"))?.textContent),
    );
    const settingsButtons = await nav.getByRole("group", { name: "Settings", exact: true }).getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => button.textContent),
    );
    const repositories = nav.getByRole("group", { name: "Projects", exact: true });
    const projectsToggle = repositories.getByRole("button", { name: "Projects", exact: true });
    const notInProject = nav.getByRole("group", { name: "Not in Project", exact: true });
    const collapsedByDefault = (await projectsToggle.getAttribute("aria-expanded")) === "false"
      && (await repositories.locator("button[title]").count()) === 0;
    const conversationsVisibleWhenCollapsed = await notInProject.getByRole("button", { name: "Conversations", exact: true }).isVisible();

    await projectsToggle.click();
    const expandedOnClick = (await projectsToggle.getAttribute("aria-expanded")) === "true";
    const repoCount = await repositories.locator("button[title]").count();

    const checks = {
      "four grouped nav sections in order": JSON.stringify(groups) === JSON.stringify(["Settings", "Projects", "Organizations", "Not in Project"]),
      "Settings lists all ten primary items": JSON.stringify(settingsButtons) === JSON.stringify(["General", "Application", "Appearance", "Shortcuts", "Notifications", "Models", "Environment", "Security & Sandbox", "Browser", "Bots"]),
      "Projects starts collapsed by default": collapsedByDefault,
      "Projects expands on click to reveal all repositories": expandedOnClick && repoCount === projectCount,
      "Not in Project lists Conversations": conversationsVisibleWhenCollapsed,
      "Give Feedback and Account are pinned at bottom": (await nav.getByRole("button", { name: "Give Feedback", exact: true }).isVisible())
        && (await nav.getByRole("button", { name: "Account", exact: true }).isVisible()),
    };

    // Click the first repository directly in Projects and toggle its merged-cleanup control.
    const first = repositories.getByRole("button", { name: "A repository with a very long name that should be truncated", exact: true });
    await first.click();
    const cleanup = settings.getByRole("radiogroup", { name: "Delete merged workspaces of A repository with a very long name that should be truncated" });
    await cleanup.getByRole("radio", { name: "Off", exact: true }).click();
    await page.waitForFunction(() => window.__PW_MERGED__.settings.projects["/repos/p0"] === false);
    checks["repository control changes the existing per-project key"] = await page.evaluate(() =>
      window.__PW_MERGED__.settings.enabled && window.__PW_MERGED__.settings.projects["/repos/p1"] === false,
    );
    checks["opened repository is active with General project page current"] = (await first.getAttribute("aria-current")) === "page"
      && (await settings.getByRole("group", { name: /settings$/ }).getByRole("button", { name: "General", exact: true }).getAttribute("aria-current")) === "page";

    const layout = await settings.evaluate((root) => {
      const navEl = root.querySelector('nav[aria-label="Settings sections"]');
      const scrollEl = [...navEl.children].find((el) => /auto|scroll/.test(getComputedStyle(el).overflowY)) ?? navEl.firstElementChild;
      const column = root.querySelector("section[aria-labelledby]");
      const n = navEl.getBoundingClientRect();
      const c = column.getBoundingClientRect();
      const outside = [...navEl.querySelectorAll("button")].filter((button) => {
        const b = button.getBoundingClientRect();
        return b.width && (b.left < n.left - 1 || b.right > n.right + 1);
      });
      const longName = navEl.querySelector("button[title] span");
      return {
        navScrolls: scrollEl.scrollHeight > scrollEl.clientHeight,
        separateColumns: n.right <= c.left + 1,
        pageOverflow: root.scrollWidth > root.clientWidth + 1,
        contentOverflow: column.scrollWidth > column.clientWidth + 1,
        outside: outside.length,
        nameTruncates: longName.scrollWidth > longName.clientWidth,
      };
    });
    if (projectCount > 2) checks["long project lists scroll inside navigation"] = layout.navScrolls;
    // The menu may be longer than its window (Settings is at most 740 px high): its last entry is in view once scrolled
    // to, and moving the keyboard focus there scrolls it in too.
    const last = notInProject.getByRole("button", { name: "Conversations", exact: true });
    const inMenu = () => last.evaluate((button) => {
      const nav = button.closest('nav[aria-label="Settings sections"]');
      const scroller = [...nav.children].find((el) => /auto|scroll/.test(getComputedStyle(el).overflowY)) ?? nav;
      const [b, s] = [button.getBoundingClientRect(), scroller.getBoundingClientRect()];
      return b.height > 0 && b.top >= s.top - 1 && b.bottom <= s.bottom + 1;
    });
    const toTop = () => nav.evaluate((nav) => { for (const el of nav.children) el.scrollTop = 0; });
    await last.scrollIntoViewIfNeeded();
    checks["the menu's last entry can be scrolled into view"] = await inMenu();
    await toTop();
    await last.focus();
    checks["keyboard focus scrolls the last entry into view"] = await inMenu();
    await toTop();
    checks["navigation and content stay in separate columns"] = layout.separateColumns;
    checks["nothing scrolls horizontally"] = !layout.pageOverflow && !layout.contentOverflow && layout.outside === 0;
    checks["long repository names truncate"] = layout.nameTruncates;

    // Collapsing Projects hides the nested list again.
    await projectsToggle.click();
    checks["Projects collapses on second click"] = (await projectsToggle.getAttribute("aria-expanded")) === "false"
      && (await repositories.locator("button[title]").count()) === 0;

    // Appearance renders grouped pill-row cards with collapsed Advanced Settings fold.
    await nav.getByRole("button", { name: "Appearance", exact: true }).click();
    checks["Appearance shows grouped pill controls and collapsed Advanced Settings"] =
      (await settings.getByRole("radiogroup", { name: "Conversation steps" }).isVisible())
      && (await settings.getByRole("radiogroup", { name: "Theme mode" }).isVisible())
      && (await settings.getByTestId("appearance-advanced-settings").evaluate((el) => el.open === false));

    if (shots) await settings.screenshot({ path: join(shots, `settings-${mode}-${width}.png`) });

    // General -> Experimental stays reachable by keyboard and syncs live phone events.
    const general = nav.getByRole("button", { name: "General", exact: true });
    await general.focus();
    await page.keyboard.press("Enter");
    await settings.getByRole("tab", { name: "Experimental", exact: true }).click();
    const toggle = settings.getByRole("switch", { name: "Native Codex" });
    await toggle.waitFor();
    await page.waitForFunction(() => !document.querySelector('[role="switch"][aria-label="Native Codex"]').disabled);
    await page.evaluate(() => window.__PW_STUB__.emit("experimental_settings_changed", { nativeCodex: true }));
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Native Codex"]').getAttribute("aria-checked") === "true");
    checks["phone changes update the open registry row"] = (await toggle.getAttribute("aria-checked")) === "true";
    checks["keyboard navigation reaches General and Experimental"] = (await general.getAttribute("aria-current")) === "page";
    checks["one nav section is current"] = (await nav.locator('[aria-current="page"]').count()) === 1;
    checks["no browser errors"] = errors.length === 0;
    failed += report(`${mode}, ${width}px`, checks, { layout, errors });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
