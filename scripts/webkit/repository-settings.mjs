#!/usr/bin/env node
// PRO-131: a project's settings under the Projects group. Paths, Preview URLs and
// Files to copy are one General page.
// Headless WebKit exercises the editor, include-file precedence and layout, and
// that no section's tabs are hidden in a narrow window.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openSettingsSection, report, serve } from "./harness.mjs";

const shots = process.env.REPOSITORY_SETTINGS_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await serve();
const browser = await launch();
let failed = 0;
const repoCases = shots
  ? [720, 1100].flatMap((width) => ["light", "dark"].map((mode) => [width, mode]))
  : [[720, "dark"], [1100, "light"]];
try {
  for (const [width, mode] of repoCases) {
      const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width, height: 800 }, {
        extra: `localStorage.setItem("raccoon.mode", ${JSON.stringify(mode)});
          (() => {
            const answers = window.__PW_STUB__.answers;
            const project = answers.list_projects.projects[0];
            project.repositorySettings = { filesToCopy: [".env*"] };
            window.__INCLUDE__ = false;
            answers.repository_files_preview = ({ path, patterns }) => ({
              rootPath: path, workspacesPath: path + "/.raccoon/worktrees", fromIncludeFile: window.__INCLUDE__,
              patterns: (window.__INCLUDE__ ? ["config/local/**"] : patterns).map(pattern => ({ pattern, error: null,
                matches: pattern === ".env*" ? [".env", ".env.local"] : ["config/local/" + "long-folder-name-".repeat(8) + "/app.json"] })),
            });
            window.__SAVES__ = [];
            answers.update_project = ({ patch }) => { window.__SAVES__.push(patch); Object.assign(project, patch); return project; };
          })();`,
      });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = page.getByRole("main", { name: "Settings", exact: true });
      const nav = settings.getByRole("navigation", { name: "Settings sections" });
      const repositories = nav.getByRole("group", { name: "Projects", exact: true });
      await repositories.waitFor();
      await page.keyboard.press("Meta+F");
      await page.getByRole("combobox", { name: "Search settings" }).fill("worktreeinclude");
      await page.getByRole("row", { name: /^Files to copy/ }).getByRole("button").first().click();
      await repositories.getByRole("button", { name: "local-0", exact: true }).click();
      const projectNav = settings.getByRole("group", { name: "local-0 settings", exact: true });
      await projectNav.getByRole("button", { name: "General", exact: true }).click();
      await page.getByText("/repos/p0/.raccoon/worktrees", { exact: true }).waitFor();
      if (shots && width === 1100) await page.getByRole("main", { name: "Settings", exact: true }).screenshot({ path: join(shots, `general-${mode}.png`) });
      const paths = await page.getByRole("button", { name: /^(Project folder|Workspace folder): / }).count();
      const navEntries = await projectNav.getByRole("button").allTextContents();
      await page.getByText(".env.local", { exact: true }).waitFor();
      // No Save button (PRO-387): a valid edit is saved on leaving the field; its preview alone saves nothing.
      const editor = page.getByRole("textbox", { name: "Files to copy" });
      await editor.fill(".env*\nconfig/local/**");
      await page.getByText(/^config\/local\/(long-folder-name-){8}\/app\.json$/).waitFor();
      const savesBeforeLeaving = await page.evaluate(() => window.__SAVES__.length);
      const noSaveButton = (await page.getByRole("main", { name: "Settings", exact: true }).getByRole("button", { name: /^Save/ }).count()) === 0;
      await editor.blur();
      await page.waitForFunction(() => window.__SAVES__.length === 1);
      await page.getByText(".env.local", { exact: true }).waitFor();
      if (shots && width === 1100) await page.getByRole("main", { name: "Settings", exact: true }).screenshot({ path: join(shots, `files-${mode}.png`) });
      await page.evaluate(() => { window.__INCLUDE__ = true; });
      await page.getByRole("button", { name: "Refresh preview", exact: true }).click();
      await page.getByText("Patterns come from this repository's .worktreeinclude", { exact: true }).waitFor();
      if (shots && width === 1100) await page.getByRole("main", { name: "Settings", exact: true }).screenshot({ path: join(shots, `include-${mode}.png`) });
      const measured = await page.evaluate(() => {
        const main = document.querySelector('main[aria-label="Settings"]');
        const textarea = main.querySelector("textarea");
        // The page column holding the project's General page.
        const section = [...main.querySelector("section[aria-labelledby]").children].find(node => !node.hidden && node.contains(textarea));
        const bounds = section.getBoundingClientRect();
        const outside = [...section.querySelectorAll("button,textarea")].filter(node => {
          const box = node.getBoundingClientRect();
          // General's cleanup controls stay mounted but hidden. Hidden controls have
          // zero rectangles at the origin, outside this column but not laid out.
          return box.width > 0 && (box.left < bounds.left - 1 || box.right > bounds.right + 1);
        }).map(node => node.textContent);
        const cleanupRows = [...section.querySelectorAll('[data-setting-id="repositories.mergedCleanup"]')];
        return { outside, cleanupShown: cleanupRows.length === 1 && cleanupRows.every(node => node.getClientRects().length > 0),
          editorVisible: textarea.getBoundingClientRect().width > 0,
          overflow: main.scrollWidth > main.clientWidth + 1, readOnly: textarea.readOnly, value: textarea.value, saves: window.__SAVES__ };
      });
      failed += report(`${width}px ${mode}`, {
        "both paths are folder paths with a menu": paths === 2,
        "Files to copy and Preview URLs have no nav entries": JSON.stringify(navEntries) === JSON.stringify(["General", "Git", "Environment", "Scripts", "Actions", "Settings files"]),
        "a previewed edit is not saved while the field has focus, and there is no Save button": savesBeforeLeaving === 0 && noSaveButton,
        "leaving the field saves both patterns": JSON.stringify(measured.saves) === JSON.stringify([{ repositorySettings: { filesToCopy: [".env*", "config/local/**"] } }]),
        "repository file overrides the editor": measured.readOnly && measured.value === "config/local/**",
        "controls and long paths fit": measured.editorVisible && !measured.overflow && measured.outside.length === 0,
        "Files to copy sits on General with its cleanup controls": measured.cleanupShown,
      }, { ...measured, navEntries });

      // Every section's tabs are drawn whole and can be pressed: none is scrolled out of its row or under Close.
      const hidden = [];
      for (const section of ["General", "Updates and devices", "Agents and models", "Secrets and variables", "Limits and safety", "Account"]) {
        await openSettingsSection(page, section);
        hidden.push(...await settings.getByRole("tablist").evaluateAll((lists, name) => lists.flatMap((list) => {
          const row = list.getBoundingClientRect();
          return [...list.querySelectorAll('[role="tab"]')].filter((tab) => {
            const box = tab.getBoundingClientRect();
            const top = document.elementFromPoint(box.right - 6, box.top + box.height / 2);
            return box.width > 0 && (box.left < row.left - 1 || box.right > row.right + 1 || !tab.contains(top));
          }).map((tab) => `${name}: ${tab.textContent}`);
        }), section));
        if (shots) await page.screenshot({ path: join(shots, `tabs-${section.split(" ")[0].toLowerCase()}-${width}-${mode}.png`) });
      }
      failed += report(`${width}px ${mode}`, { "every tab of every section can be seen and pressed": hidden.length === 0 }, hidden);
      await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exitCode = failed ? 1 : 0;
