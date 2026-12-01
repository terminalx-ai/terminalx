#!/usr/bin/env node
// WebKit layout check for inline tab title rename (PRO-289):
// - double-clicking a tab title turns it into an inline input with its name selected;
// - the tab keeps its exact width while editing;
// - the hint bar renders beneath the tab strip and never overlaps the chat's first message;
// - Escape cancels and keeps the original title; Enter saves; saving empty restores the generated title;
// - tab menu "Rename chat…" also starts inline editing in place.
//
//   pnpm build && node scripts/webkit/inline-tab-rename.mjs
import { readFile } from "node:fs/promises";
import { launch, report, serve, sidebar } from "./harness.mjs";

const stub = `${await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8")}`;
const SLACK = 1;

const setup = () => {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, sidebarOpen: true, tabStrip: true }));
  const answers = window.__PW_STUB__.answers;
  const at = (n) => new Date(Date.UTC(2026, 10, 1, 10, 0, n)).toISOString();
  const WORKTREE = "/repos/p0/.raccoon/worktrees/inline-rename";
  const sessions = [
    {
      id: "s-rename",
      projectPath: "/repos/p0",
      cwd: WORKTREE,
      worktreeName: "inline-rename",
      branch: "feat/inline-rename",
      worktreeRemoved: false,
      title: "Inline rename session",
      created: at(0),
      modified: at(2),
      archived: false,
      pinned: false,
      activeTab: "t1",
      tabs: [
        { id: "t1", harness: "claude", title: "Fix duplicate permission cards", model: "", permissionMode: "default", status: "idle", created: at(1), modified: at(1) },
        { id: "t2", harness: "codex", title: "Refactor auth token refresh", model: "", permissionMode: "default", status: "idle", created: at(2), modified: at(2) },
      ],
    },
  ];
  Object.assign(answers, {
    list_harnesses: [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }],
    list_sessions: () => structuredClone(sessions),
    list_workspaces: [
      { path: "/repos/p0", name: "main", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
      { path: WORKTREE, name: "inline-rename", branch: "feat/inline-rename", head: "def", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
    ],
    load_tab_events: [
      { id: "e1", sessionId: "s-rename", tabId: "t1", harness: "claude", seq: 1, ts: at(1), payload: { type: "user_message", text: "First prompt in this chat", queued: false } },
      { id: "e2", sessionId: "s-rename", tabId: "t1", harness: "claude", seq: 2, ts: at(2), payload: { type: "turn_started" } },
      { id: "e3", sessionId: "s-rename", tabId: "t1", harness: "claude", seq: 3, ts: at(3), payload: { type: "assistant_text", text: "Done." } },
      { id: "e4", sessionId: "s-rename", tabId: "t1", harness: "claude", seq: 4, ts: at(4), payload: { type: "turn_completed", status: "ok", finalText: "Done." } },
    ],
    rename_tab: ({ sessionId, tabId, title }) => {
      const tab = sessions.find((s) => s.id === sessionId)?.tabs.find((t) => t.id === tabId);
      if (tab) {
        if (title) {
          if (!tab.titlePinned && tab.title) tab.generatedTitle = tab.title;
          tab.title = title;
          tab.titlePinned = true;
        } else {
          tab.title = tab.generatedTitle ?? "Fix duplicate permission cards";
          delete tab.generatedTitle;
          tab.titlePinned = false;
        }
      }
      window.__PW_STUB__.emit("session_updated", structuredClone(sessions[0]));
      return null;
    },
    tab_pane: null,
    pty_shells: [],
    pty_detach_all: null,
    browser_pages: [],
    set_active_tab: null,
    work_status: { isRepo: true, dirty: false, branch: "feat/inline-rename", defaultBranch: "main", head: "def" },
  });
};

const server = await serve();
const browser = await launch();
let failed = 0;

const painted = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

{
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${stub}\n(${setup})();`);
  await page.goto(server.url);
  const list = (await sidebar(page)).locator('[data-testid="conversation-list"]');
  await list.getByRole("button", { name: /feat\/inline-rename/ }).click();
  await page.locator('[data-tab-key="agent:t1"]').waitFor();
  await page.locator('[data-testid="reader-message"]').first().waitFor();
  await painted(page);

  const beforeWidth = await page.locator('[data-tab-key="agent:t1"]').evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await page.locator('[data-tab-key="agent:t1"] [role="tab"]').dblclick();
  await page.locator('[data-testid="inline-tab-rename-input"]').waitFor();
  await painted(page);

  const editing = await page.evaluate(() => {
    const tab = document.querySelector('[data-tab-key="agent:t1"]');
    const input = document.querySelector('[data-testid="inline-tab-rename-input"]');
    const hint = document.querySelector('[data-testid="inline-tab-rename-hint"]');
    const firstMessage = document.querySelector('[data-testid="reader-message"]');
    const tabRect = tab.getBoundingClientRect();
    const hintRect = hint.getBoundingClientRect();
    const msgRect = firstMessage.getBoundingClientRect();
    return {
      tabWidth: Math.round(tabRect.width),
      selectedAll: input.selectionStart === 0 && input.selectionEnd === input.value.length,
      focused: document.activeElement === input,
      hintText: hint.textContent ?? "",
      hintBottom: Math.round(hintRect.bottom),
      firstMessageTop: Math.round(msgRect.top),
    };
  });

  failed += report("inline tab rename layout", {
    "tab keeps its width while editing": Math.abs(editing.tabWidth - beforeWidth) <= SLACK,
    "input is focused with current name selected": editing.focused && editing.selectedAll,
    "hint names Save, Cancel, and the generated title": editing.hintText.includes("Save") && editing.hintText.includes("Cancel") && editing.hintText.includes("Fix duplicate permission cards"),
    "hint does not cover the chat's first message": editing.hintBottom <= editing.firstMessageTop + SLACK,
  }, { beforeWidth, editing });

  // Escape cancels without changing the title.
  await page.keyboard.type("Temporary");
  await page.keyboard.press("Escape");
  await painted(page);
  const afterEscape = await page.locator('[data-tab-key="agent:t1"] [role="tab"]').getAttribute("aria-label");

  // Context menu Rename starts inline editing; Enter saves; empty Enter resets to generated title.
  await page.locator('[data-tab-key="agent:t1"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename chat…" }).click();
  await page.locator('[data-testid="inline-tab-rename-input"]').waitFor();
  await page.keyboard.type("Permission dedupe");
  await page.keyboard.press("Enter");
  await painted(page);
  const afterSave = await page.locator('[data-tab-key="agent:t1"] [role="tab"]').getAttribute("aria-label");

  await page.locator('[data-tab-key="agent:t1"] [role="tab"]').dblclick();
  await page.locator('[data-testid="inline-tab-rename-input"]').waitFor();
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await painted(page);
  const afterReset = await page.locator('[data-tab-key="agent:t1"] [role="tab"]').getAttribute("aria-label");

  failed += report("inline tab rename interactions", {
    "Escape restores the previous name": afterEscape === "Fix duplicate permission cards",
    "Menu Rename + Enter saves the new name": afterSave === "Permission dedupe",
    "Empty Enter restores the generated title": afterReset === "Fix duplicate permission cards",
  }, { afterEscape, afterSave, afterReset });

  await page.close();
}

await browser.close();
server.close();
if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("inline tab rename: all checks passed");
